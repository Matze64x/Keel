//! Uninstalling the app from within (Settings → App → "Uninstall…"), with or without its data. Only
//! a copy its installer put where it is ([`can_uninstall`]).
//!
//! - Linux: removes what the installer wrote (the program, the menu entry, the icons: the same list
//!   as the installer's own `--uninstall`), then the app exits.
//! - Windows: a running program can't delete itself: the app exits and starts its `uninstall.exe`
//!   quietly as the last thing it does.
//!
//! The data goes when the app exits, and what its webview still holds or writes then right after,
//! by a small process that outlives the app. Files the user chose a place for (backups, exports)
//! are never touched.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

use tauri::{AppHandle, Manager, Runtime};

use crate::updater::{Installation, Os};

/// An app's own part in being uninstalled (`app.manage(UninstallHooks { … })`), e.g. Keel's desktop
/// app, which other apps may depend on
#[derive(Clone, Copy)]
pub struct UninstallHooks {
    /// Why it can't be uninstalled now (for the user): asked first, nothing is removed then
    pub refuse: fn(&AppHandle) -> Option<String>,
    /// The program is removed (Windows: about to be): undoes what the app set up elsewhere, and exits
    /// the app (`AppHandle::exit`, once it saved what's due)
    pub exit: fn(&AppHandle),
}

/// The uninstall under way: what's left to do when the app exits
#[derive(Default)]
pub struct UninstallState(OnceLock<AtExit>);

#[derive(Clone, Debug, PartialEq, Eq)]
struct AtExit {
    /// Windows' uninstaller
    uninstaller: Option<PathBuf>,
    /// The folders to delete
    data: Vec<PathBuf>,
}

/// The program's folder, if the app's installer put it there. Linux: `~/.local/bin/<binary>`;
/// Windows: the installer's `uninstall.exe` is next to it.
pub(crate) fn installed_in<'a>(copy: &Installation<'a>) -> Option<&'a Path> {
    let exe = copy.exe?;
    let dir = exe.parent()?;
    let installed = match copy.os {
        Os::Linux => {
            exe.file_name().is_some_and(|name| name == copy.binary)
                && copy.home.is_some_and(|home| {
                    let bin = home.join(".local").join("bin");
                    // (the program's path is the canonical one: ~/.local/bin may be a link)
                    dir == bin || bin.canonicalize().is_ok_and(|bin| dir == bin)
                })
        }
        Os::Windows => dir.join("uninstall.exe").is_file(),
        Os::Other => false,
    };
    installed.then_some(dir)
}

/// Whether the copy can uninstall itself: installed by its installer (also one built locally, which
/// never updates itself), not portable, not a debug build
pub fn can_uninstall(copy: &Installation<'_>) -> bool {
    !copy.debug && !copy.portable && installed_in(copy).is_some()
}

/// What the Linux installer writes besides the program (`share`: `$XDG_DATA_HOME`)
fn linux_files(share: &Path, binary: &str) -> Vec<PathBuf> {
    let icons = share.join("icons/hicolor");
    let mut files = vec![share.join("applications").join(format!("{binary}.desktop"))];
    files.extend(["32x32", "128x128", "256x256"].iter().map(|size| icons.join(size).join("apps").join(format!("{binary}.png"))));
    files
}

/// Removes the installed program, menu entry and icons. Fails only if the program stays.
fn remove_linux(program: &Path, share: &Path, binary: &str) -> Result<(), String> {
    match std::fs::remove_file(program) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("Can’t remove {}: {e}", program.display())),
        _ => {}
    }
    for file in linux_files(share, binary) {
        if let Err(e) = std::fs::remove_file(&file)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            log::warn!("can't remove {}: {e}", file.display());
        }
    }
    Ok(())
}

/// Of the system's folders for the app, those that are the app's alone (named by its identifier),
/// each once
fn own_dirs(identifier: &str, dirs: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    let mut own: Vec<PathBuf> = Vec::new();
    for dir in dirs {
        if !identifier.is_empty() && dir.is_absolute() && dir.file_name() == Some(OsStr::new(identifier)) && !own.contains(&dir) {
            own.push(dir);
        }
    }
    own
}

fn data_dirs<R: Runtime>(app: &AppHandle<R>) -> Vec<PathBuf> {
    let path = app.path();
    own_dirs(&app.config().identifier, [path.app_data_dir(), path.app_local_data_dir(), path.app_config_dir(), path.app_cache_dir()].into_iter().flatten())
}

fn quiet(command: &mut Command) -> &mut Command {
    // (a folder that stays: a process keeps the one it's started in from being deleted on Windows)
    command.current_dir(std::env::temp_dir()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
}

/// Starts the process that deletes `dirs` once process `pid` (this one) is gone, trying again for a while: the
/// webview's processes end a moment later and may hold or write files until then
#[cfg(not(windows))]
fn delete_after_exit(pid: u32, dirs: &[PathBuf]) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    const SCRIPT: &str = r#"pid=$1; shift
i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.2; i=$((i+1)); done
for i in 1 2 3; do rm -rf -- "$@"; sleep 1; done"#;
    // (a process group of its own: closing the terminal the app was started from doesn't end it)
    quiet(Command::new("sh").args(["-c", SCRIPT, "sh"]).arg(pid.to_string()).args(dirs)).process_group(0).spawn().map(drop)
}

// (Windows refuses to delete what's still held: no need to wait for the process itself)
#[cfg(windows)]
fn delete_after_exit(_pid: u32, dirs: &[PathBuf]) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    for dir in dirs {
        // (the path in a variable, expanded late (`!…!`): nothing in it is read as part of the command)
        quiet(&mut Command::new("cmd"))
            .env("KEEL_UNINSTALL_DIR", dir)
            .raw_arg(r#"/D /V:ON /C "for /L %i in (1,1,60) do @if exist "!KEEL_UNINSTALL_DIR!" (rmdir /S /Q "!KEEL_UNINSTALL_DIR!" & ping -n 2 127.0.0.1)""#)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()?;
    }
    Ok(())
}

/// Whether the app is being uninstalled (no update installs any more)
pub(crate) fn under_way<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<UninstallState>().is_some_and(|state| state.0.get().is_some())
}

/// What's left when the app exits (the updater's plugin calls it)
pub(crate) fn at_exit<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<UninstallState>() else { return };
    let Some(left) = state.0.get() else { return };
    // (first: without it, Keel's desktop app sees that the data is gone as soon as this process is,
    // and doesn't bring the folder back; the app makes it anew if it starts again)
    for dir in &left.data {
        let _ = std::fs::remove_file(dir.join(crate::desktop::lock::LOCK_FILE));
    }
    if let Some(uninstaller) = &left.uninstaller
        && let Err(e) = quiet(Command::new(uninstaller).arg("/S")).spawn()
    {
        // (the app stays installed: its data too)
        eprintln!("keel: can't start {}: {e}", uninstaller.display());
        return;
    }
    if left.data.is_empty() {
        return;
    }
    // (first: Windows' uninstaller ends this process if it's still there)
    if let Err(e) = delete_after_exit(std::process::id(), &left.data) {
        eprintln!("keel: can't delete the rest of the data: {e}");
    }
    for dir in &left.data {
        // (all that isn't held)
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// Uninstalls the app and exits it; `delete_data`: its data on this PC too. An error: nothing was
/// removed, the app goes on.
#[tauri::command(async)]
pub fn updater_uninstall(app: AppHandle, delete_data: bool) -> Result<(), String> {
    let exe = tauri::utils::platform::current_exe().map_err(|e| format!("Can’t uninstall: {e}"))?;
    let refused = "This copy wasn’t installed by its installer: delete it where it is.";
    let (dir, binary) = crate::updater::with_installation(&app, |copy| can_uninstall(copy).then(|| (installed_in(copy).map(Path::to_path_buf), copy.binary.to_string()))).ok_or(refused)?;
    let dir = dir.ok_or(refused)?;
    let hooks = app.try_state::<UninstallHooks>().map(|hooks| *hooks);
    if let Some(why) = hooks.and_then(|hooks| (hooks.refuse)(&app)) {
        return Err(why);
    }
    log::info!("uninstalling{}", if delete_data { ", with the data" } else { ", keeping the data" });
    let uninstaller = match Os::CURRENT {
        Os::Linux => {
            let share = app.path().data_dir().map_err(|e| format!("Can’t uninstall: {e}"))?;
            remove_linux(&exe, &share, &binary)?;
            // (the menu's cache, as the installer does; not waited for)
            let _ = quiet(Command::new("update-desktop-database").arg("-q").arg(share.join("applications"))).spawn();
            None
        }
        Os::Windows => Some(dir.join("uninstall.exe")),
        Os::Other => return Err(refused.into()),
    };
    // (Keel's desktop app, which updates the closed app, would install it again; the app writes the
    // file at its next start, once it's installed again)
    if let Some(dir) = app.try_state::<crate::desktop::DataDir>() {
        let _ = std::fs::remove_file(dir.path.join(crate::updater::UPDATE_FILE));
    }
    let data = if delete_data { data_dirs(&app) } else { Vec::new() };
    if let Some(state) = app.try_state::<UninstallState>() {
        let _ = state.0.set(AtExit { uninstaller, data });
    }
    match hooks {
        Some(hooks) => (hooks.exit)(&app),
        None => app.exit(0),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy<'a>(os: Os, exe: &'a Path, home: Option<&'a Path>) -> Installation<'a> {
        Installation { os, arch: "x86_64", exe: Some(exe), binary: "discipline", version: "0.1.0", portable: false, home, debug: false }
    }

    #[test]
    fn only_a_copy_its_installer_put_there() {
        let home = tempfile::tempdir().unwrap();
        let program = home.path().join(".local/bin/discipline");
        // (also a locally built one, version 0.1.0)
        assert!(can_uninstall(&copy(Os::Linux, &program, Some(home.path()))));
        assert!(!can_uninstall(&Installation { portable: true, ..copy(Os::Linux, &program, Some(home.path())) }));
        assert!(!can_uninstall(&Installation { debug: true, ..copy(Os::Linux, &program, Some(home.path())) }));
        assert!(!can_uninstall(&copy(Os::Linux, Path::new("/usr/bin/discipline"), Some(home.path()))));
        let exe = home.path().join("Discipline.exe");
        assert!(!can_uninstall(&copy(Os::Windows, &exe, None)));
        std::fs::write(home.path().join("uninstall.exe"), "").unwrap();
        assert!(can_uninstall(&copy(Os::Windows, &exe, None)));
    }

    #[test]
    fn linux_removes_the_installers_files_and_nothing_else() {
        let root = tempfile::tempdir().unwrap();
        let share = root.path().join("share");
        let program = root.path().join("bin/discipline");
        let mut files = linux_files(&share, "discipline");
        files.push(program.clone());
        let others = [root.path().join("bin/cogito"), share.join("applications/cogito.desktop"), share.join("matze64x.discipline/sync.json")];
        for file in files.iter().chain(&others) {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x").unwrap();
        }
        remove_linux(&program, &share, "discipline").unwrap();
        assert!(files.iter().all(|f| !f.exists()));
        assert!(others.iter().all(|f| f.exists()));
        // (gone already: fine)
        remove_linux(&program, &share, "discipline").unwrap();
    }

    #[test]
    fn deletes_only_folders_named_by_the_identifier() {
        let root = std::env::temp_dir();
        let own = root.join("matze64x.discipline");
        let local = root.join("local").join("matze64x.discipline");
        assert_eq!(own_dirs("matze64x.discipline", [own.clone(), own.clone(), root.clone(), local.clone(), PathBuf::from("matze64x.discipline")]), [own, local]);
        assert!(own_dirs("", [root]).is_empty());
    }

    #[test]
    fn the_rest_of_the_data_goes_without_the_app() {
        let root = tempfile::tempdir().unwrap();
        // (a name a shell could misread)
        let dir = root.path().join("it's & %PATH% $HOME a");
        let kept = root.path().join("kept");
        std::fs::create_dir_all(dir.join("webview")).unwrap();
        std::fs::create_dir_all(&kept).unwrap();
        std::fs::write(dir.join("webview/file"), "x").unwrap();
        // (a process that isn't there)
        delete_after_exit(i32::MAX as u32, std::slice::from_ref(&dir)).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while dir.exists() {
            assert!(std::time::Instant::now() < deadline, "not deleted");
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert!(kept.exists());
    }
}
