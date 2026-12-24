//! The desktop app updates itself from the app's GitHub releases (feature `updater`), with Tauri's
//! updater plugin: it reads the release's `latest.json`, downloads the package for this platform and
//! verifies its signature with the public key in the app's `tauri.conf.json` (`plugins.updater`).
//!
//! How a copy gets new versions depends on how it was made and installed ([`Mode`]):
//! - A release build (a release-shaped version such as `2026.1130.7`, set by Keel's release
//!   workflow) installed by the app's installer updates itself:
//!   - Windows (NSIS, per user): Tauri's updater runs the new installer (with its small progress
//!     window), which restarts the app when asked to;
//!   - Linux (the `-install.sh`, program `~/.local/bin/<binary>`): the new script is downloaded and
//!     verified by the plugin (entry `linux-x86_64-installer` in `latest.json`; Tauri's own Linux
//!     install step only replaces AppImages), then run here, quietly; the app restarts.
//! - Portable copies, a `.deb`, a program copied elsewhere, a locally built copy (another version,
//!   e.g. tauri.conf.json's 0.1.0): never updated here; a check on request tells the new version and
//!   opens its release page.
//! - Debug builds, other systems and architectures (the releases have x86_64 only): nothing.
//!
//! When to install is the web side's decision (keel/updates, the app's update setting): right away
//! after "Update" ([`updater_install`], then a restart), or when the app exits
//! ([`updater_install_on_exit`]), never while it's being used.
//!
//! Known limit (Windows): an exit because the user logs off or shuts down can't be told apart from
//! closing the app (Tauri reports neither), so the installer may start then; Windows then ends it
//! with the session, and the next start finds the update again.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, RunEvent, Runtime};
pub use tauri_plugin_updater::Update;
use tauri_plugin_updater::UpdaterExt;

use crate::desktop::DataDir;

/// How long the Linux installer may run (it copies the program, the icons, the menu entry)
const INSTALLER_TIMEOUT: Duration = Duration::from_secs(60);

/// How this copy of the app gets new versions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// A release build installed by the app's installer: it updates itself.
    Installed,
    /// The portable version (its data folder next to it): a check on request only.
    Portable,
    /// Installed some other way (a `.deb`, a program copied elsewhere), or built locally: a check
    /// on request only.
    Other,
    /// A debug build: no updates.
    Development,
    /// A system or architecture the releases don't have (e.g. macOS, Linux on ARM): no updates.
    Unsupported,
    /// (read from a newer version's keel-update.json: a mode this version doesn't know)
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    Linux,
    Windows,
    Other,
}

impl Os {
    pub const CURRENT: Os = if cfg!(target_os = "linux") {
        Os::Linux
    } else if cfg!(target_os = "windows") {
        Os::Windows
    } else {
        Os::Other
    };
}

/// What decides a copy's [`Mode`]: where and how it runs.
#[derive(Clone, Copy, Debug)]
pub struct Installation<'a> {
    pub os: Os,
    /// `std::env::consts::ARCH`
    pub arch: &'a str,
    /// The program's path
    pub exe: Option<&'a Path>,
    /// The program's file name as the build makes it (the app's crate name), e.g. `discipline`
    pub binary: &'a str,
    /// The app's version (tauri.conf.json's)
    pub version: &'a str,
    /// It runs in portable mode (keel::desktop's data folder next to it)
    pub portable: bool,
    /// The user's home folder
    pub home: Option<&'a Path>,
    /// A debug build
    pub debug: bool,
}

/// Whether `name` is a release's name as keel-release gives it (`isReleaseName`): the commit's day
/// and short hash, e.g. `2026-12-01 9cbcd68`
pub fn is_release_name(name: &str) -> bool {
    let Some((day, hash)) = name.split_once(' ') else { return false };
    let day: Vec<&str> = day.split('-').collect();
    let digits = |part: &str, len: usize| part.len() == len && part.bytes().all(|b| b.is_ascii_digit());
    day.len() == 3
        && digits(day[0], 4)
        && digits(day[1], 2)
        && digits(day[2], 2)
        && (7..=40).contains(&hash.len())
        && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether `version` is one Keel's release workflow gives: `<year>.<month><day>.<run>`, e.g.
/// `2026.1130.7` or `2027.105.12` (keel-release's `releaseVersion`). A copy with another version
/// was built elsewhere (e.g. tauri.conf.json's `0.1.0`) and never updates itself.
pub fn is_release_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    let number = |part: &str| (!part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()) && !(part.len() > 1 && part.starts_with('0'))).then(|| part.parse::<u64>().ok()).flatten();
    let [Some(year), Some(day), Some(_run)] = [0, 1, 2].map(|i| parts.get(i).copied().and_then(number)) else { return false };
    parts.len() == 3 && (2000..=9999).contains(&year) && (1..=12).contains(&(day / 100)) && (1..=31).contains(&(day % 100))
}

/// How the copy gets new versions. Linux: installed if the program is `~/.local/bin/<binary>`
/// (where the installer puts it); Windows: if the installer's `uninstall.exe` is next to it. Both
/// only for a release build.
pub fn mode_of(copy: Installation<'_>) -> Mode {
    if copy.debug {
        return Mode::Development;
    }
    if target(copy.os, copy.arch).is_none() {
        return Mode::Unsupported;
    }
    if copy.portable {
        return Mode::Portable;
    }
    if !is_release_version(copy.version) {
        return Mode::Other;
    }
    if crate::uninstall::installed_in(&copy).is_some() { Mode::Installed } else { Mode::Other }
}

/// The entry of `latest.json` this platform's copies update from: `linux-x86_64-installer` (the
/// `-install.sh`, Keel's own name: not one Tauri's updater knows), `windows-x86_64-nsis`. None for
/// what the releases don't have.
pub fn target(os: Os, arch: &str) -> Option<String> {
    match (os, arch) {
        (Os::Linux, "x86_64") => Some("linux-x86_64-installer".into()),
        (Os::Windows, "x86_64") => Some("windows-x86_64-nsis".into()),
        _ => None,
    }
}

/// `f` of this copy
pub(crate) fn with_installation<R: Runtime, T>(app: &AppHandle<R>, f: impl FnOnce(&Installation<'_>) -> T) -> T {
    let exe = tauri::utils::platform::current_exe().ok();
    let home = app.path().home_dir().ok();
    let version = app.package_info().version.to_string();
    // (the program's name: tauri.conf.json's mainBinaryName where the crate is named otherwise,
    // e.g. Keel's desktop app, crate keel-app, program keel)
    let binary = app.config().main_binary_name.clone().unwrap_or_else(|| app.package_info().crate_name.to_string());
    f(&Installation {
        os: Os::CURRENT,
        arch: std::env::consts::ARCH,
        exe: exe.as_deref(),
        binary: &binary,
        version: &version,
        portable: app.try_state::<DataDir>().is_some_and(|dir| dir.portable),
        home: home.as_deref(),
        debug: cfg!(debug_assertions),
    })
}

/// This copy's mode.
pub fn mode<R: Runtime>(app: &AppHandle<R>) -> Mode {
    // (an AppImage would be replaced by Tauri's own step; none is built, so it's not installed here)
    #[cfg(target_os = "linux")]
    let appimage = app.env().appimage.is_some();
    // (Tauri knows AppImages only on Linux)
    #[cfg(not(target_os = "linux"))]
    let appimage = false;
    match with_installation(app, |copy| mode_of(*copy)) {
        Mode::Installed if appimage => Mode::Other,
        mode => mode,
    }
}

/// What's wrong with tauri.conf.json's `plugins.updater` (None: fine). Required: the public key, the
/// endpoints over https, `requireSignedVersion: true` (the signature names the version: a manifest
/// can't pass off an older package as a newer version), and in a release build no `dangerous…`
/// option.
pub fn config_problem(config: Option<&Value>, release: bool) -> Option<String> {
    let problem = |what: &str| Some(format!("Updates are switched off: tauri.conf.json’s plugins.updater {what}."));
    let Some(config) = config.and_then(Value::as_object) else { return problem("is missing") };
    if !config.get("pubkey").and_then(Value::as_str).is_some_and(|key| !key.trim().is_empty()) {
        return problem("has no pubkey");
    }
    if config.get("requireSignedVersion").and_then(Value::as_bool) != Some(true) {
        return problem("needs \"requireSignedVersion\": true");
    }
    let endpoints = config.get("endpoints").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if endpoints.is_empty() {
        return problem("has no endpoints");
    }
    if release {
        if endpoints.iter().any(|endpoint| !endpoint.as_str().is_some_and(|url| url.starts_with("https://"))) {
            return problem("has an endpoint that isn’t https");
        }
        let dangerous = |(key, value): (&String, &Value)| key.starts_with("dangerous") && value != &Value::Bool(false);
        if let Some((key, _)) = config.iter().find(|entry| dangerous(*entry)) {
            return problem(&format!("has {key}"));
        }
    }
    None
}

/// `https://github.com/<owner>/<repo>/releases/` of the (first) endpoint that is a GitHub release's
/// address (`…/releases/latest/download/latest.json`)
fn releases_prefix(config: Option<&Value>) -> Option<String> {
    config?.get("endpoints")?.as_array()?.iter().filter_map(Value::as_str).find_map(github_releases)
}

fn github_releases(endpoint: &str) -> Option<String> {
    let rest = endpoint.strip_prefix("https://github.com/")?;
    let mut parts = rest.splitn(4, '/');
    let (owner, repo, releases) = (parts.next()?, parts.next()?, parts.next()?);
    let name = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) && part != "." && part != "..";
    (name(owner) && name(repo) && releases == "releases").then(|| format!("https://github.com/{owner}/{repo}/releases/"))
}

/// Whether `page` may be opened: a page of the app's own releases (the repository of the endpoint),
/// plain URL characters only.
pub fn is_release_page(page: &str, config: Option<&Value>) -> bool {
    let Some(prefix) = releases_prefix(config) else { return false };
    page.starts_with(&prefix) && !page.contains("..") && page.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~/%".contains(&b) || b == b':')
}

/// The update found by the last check, its package once downloaded (verified), and whether to
/// install it when the app exits; and why updates are off, if they are.
#[derive(Default)]
pub struct UpdaterState {
    pending: Mutex<Pending>,
    problem: OnceLock<String>,
}

#[derive(Default)]
struct Pending {
    update: Option<Update>,
    package: Option<Vec<u8>>,
    on_exit: bool,
}

impl UpdaterState {
    fn lock(&self) -> std::sync::MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Sets the updater up (keel::desktop::setup does): Tauri's updater plugin if tauri.conf.json's
/// `plugins.updater` is fine (else updates are off, and [`Status::problem`] says why: the app still
/// starts), then Keel's, which installs an update when the app exits (registered here, after the
/// app's own plugins: Windows' installer ends the process, later Exit handlers wouldn't run).
pub fn setup<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if app.try_state::<UpdaterState>().is_none() {
        app.manage(UpdaterState::default());
    }
    app.manage(crate::uninstall::UninstallState::default());
    let state = app.state::<UpdaterState>();
    match config_problem(app.config().plugins.0.get("updater"), !cfg!(debug_assertions)) {
        Some(problem) => {
            // (the window logs it, see keel/updates)
        log::debug!("updates are off: {problem}");
            let _ = state.problem.set(problem);
        }
        None => app.plugin(tauri_plugin_updater::Builder::new().build())?,
    }
    // (for Keel's desktop app, which updates the app while it's closed)
    if let Some(dir) = app.try_state::<DataDir>() {
        write_update_info(app, &dir.path);
    }
    app.plugin(plugin())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Status {
    pub mode: Mode,
    /// The installed version (tauri.conf.json's, set by the release workflow)
    pub version: String,
    /// Why updates are off (tauri.conf.json's plugins.updater), if they are
    pub problem: Option<String>,
    /// The app's name
    pub name: String,
    /// It can uninstall itself ([`crate::uninstall`])
    pub uninstalls: bool,
}

/// A newer version, as `latest.json` announces it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Found {
    pub version: String,
    /// What the app shows (`latest.json`'s `display_version`; not `name`, which Tauri's updater
    /// reads as `version`): the commit's day and hash, as the web app's version, e.g.
    /// `2026-12-01 9cbcd68`; None for a release without one (or another shape)
    pub display: Option<String>,
    pub notes: Option<String>,
    /// When it was published (RFC 3339, as in `latest.json`)
    pub date: Option<String>,
    /// The release's page (`latest.json`'s `page`), where it can be downloaded by hand
    pub page: Option<String>,
}

fn state<R: Runtime>(app: &AppHandle<R>) -> Result<tauri::State<'_, UpdaterState>, String> {
    let state = app.try_state::<UpdaterState>().ok_or("The updater isn’t set up (keel::desktop::setup).")?;
    match state.problem.get() {
        Some(problem) => Err(problem.clone()),
        None => Ok(state),
    }
}

/// The update's name in the log: its `display_version` (the commit's day and hash, as the web app's
/// version) with the release's number, or the number alone
fn name_of(update: &Update) -> String {
    match update.raw_json.get("display_version").and_then(|name| name.as_str()).filter(|name| is_release_name(name)) {
        Some(name) => format!("{name} ({})", update.version),
        None => update.version.clone(),
    }
}

fn page_of<R: Runtime>(app: &AppHandle<R>, update: &Update) -> Option<String> {
    let page = update.raw_json.get("page")?.as_str()?;
    is_release_page(page, app.config().plugins.0.get("updater")).then(|| page.to_string())
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> Status {
    let problem = app.try_state::<UpdaterState>().and_then(|state| state.problem.get().cloned());
    Status {
        mode: mode(app),
        version: app.package_info().version.to_string(),
        problem,
        name: app.package_info().name.clone(),
        uninstalls: with_installation(app, crate::uninstall::can_uninstall),
    }
}

/// Asks the release's `latest.json` whether a newer version is out.
pub async fn check<R: Runtime>(app: &AppHandle<R>) -> Result<Option<Found>, String> {
    // (only on the systems the releases have: see `mode`)
    let os_target = target(Os::CURRENT, std::env::consts::ARCH).ok_or("Updates aren’t available on this system.")?;
    state(app)?;
    let fail = |e: tauri_plugin_updater::Error| {
        // (the window logs the check, by the versions' names)
        let message = format!("Can’t check for updates: {e}");
        log::debug!("{message}");
        message
    };
    let updater = app.updater_builder().target(os_target).build().map_err(fail)?;
    let update = updater.check().await.map_err(fail)?;
    let state = state(app)?;
    let mut pending = state.lock();
    let Some(update) = update else {
        log::debug!("update check: up to date ({})", app.package_info().version);
        *pending = Pending::default();
        return Ok(None);
    };
    log::debug!("update check: {} found (this is {})", update.version, app.package_info().version);
    let found = Found {
        version: update.version.clone(),
        display: update.raw_json.get("display_version").and_then(|name| name.as_str()).filter(|name| is_release_name(name)).map(str::to_string),
        notes: update.body.clone(),
        date: update.raw_json.get("pub_date").and_then(|date| date.as_str()).map(str::to_string),
        page: page_of(app, &update),
    };
    if pending.update.as_ref().is_none_or(|known| known.version != update.version || known.download_url != update.download_url) {
        pending.package = None;
    }
    pending.update = Some(update);
    Ok(Some(found))
}

/// Downloads the package of the update the last check found and verifies its signature (Tauri's
/// updater). Only for a copy that updates itself.
pub async fn download<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let update = {
        let state = state(app)?;
        let pending = state.lock();
        if pending.package.is_some() {
            return Ok(());
        }
        pending.update.clone().ok_or("No update to download: check first.")?
    };
    log::info!("downloading {}", name_of(&update));
    let package = update.download(|_, _| {}, || {}).await.map_err(|e| {
        let message = format!("Can’t download the update: {e}");
        log::warn!("{message}");
        message
    })?;
    log::info!("downloaded {} ({} bytes, signature verified)", name_of(&update), package.len());
    let state = state(app)?;
    let mut pending = state.lock();
    // (still the update the last check found)
    if pending.update.as_ref().is_some_and(|known| known.version == update.version && known.download_url == update.download_url) {
        pending.package = Some(package);
    }
    Ok(())
}

/// The update the last check found and its verified package, taken out (it's installed once).
pub fn take_downloaded<R: Runtime>(app: &AppHandle<R>) -> Option<(Update, Vec<u8>)> {
    let state = app.try_state::<UpdaterState>()?;
    let mut pending = state.lock();
    let package = pending.package.take()?;
    pending.on_exit = false;
    Some((pending.update.clone()?, package))
}

/// Where the Linux installer is written before it runs (the user's own cache folder, not /tmp).
fn installer_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    app.path().app_cache_dir().unwrap_or_else(|_| std::env::temp_dir())
}

/// Runs the app's Linux installer (`-install.sh`, already verified) quietly: written to `dir`, run
/// with `sh` (its output into a file next to it, kept only for the error), stopped after `timeout`
/// (e.g. a hanging `update-desktop-database` must not keep the app from exiting), removed again.
pub fn run_linux_installer(script: &[u8], dir: &Path, timeout: Duration) -> Result<(), String> {
    use std::io::Write;
    let fail = |e: std::io::Error| format!("Can’t run the installer: {e}");
    std::fs::create_dir_all(dir).map_err(fail)?;
    let path = dir.join(format!("update-{}-install.sh", std::process::id()));
    let log = dir.join(format!("update-{}-install.log", std::process::id()));
    let new_file = |path: &Path, mode: u32| {
        let _ = std::fs::remove_file(path);
        let mut options = std::fs::OpenOptions::new();
        // (a new file: never one someone else put there)
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
        #[cfg(not(unix))]
        let _ = mode;
        options.open(path)
    };
    let result = (|| {
        let mut file = new_file(&path, 0o700).map_err(fail)?;
        file.write_all(script).and_then(|()| file.sync_all()).map_err(fail)?;
        drop(file);
        let output = new_file(&log, 0o600).map_err(fail)?;
        let mut child = std::process::Command::new("sh")
            .arg(&path)
            .stdin(std::process::Stdio::null())
            .stdout(output.try_clone().map_err(fail)?)
            .stderr(output)
            .spawn()
            .map_err(fail)?;
        let deadline = Instant::now() + timeout;
        let status = loop {
            if let Some(status) = child.try_wait().map_err(fail)? {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("The installer didn’t finish within {timeout:?}."));
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        if status.success() {
            return Ok(());
        }
        let said = std::fs::read_to_string(&log).unwrap_or_default();
        let said = said.trim().lines().last().unwrap_or_default().to_string();
        Err(format!("The installer failed ({status}){}", if said.is_empty() { String::new() } else { format!(": {said}") }))
    })();
    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(&log);
    result
}

/// How the app comes back after an update is installed
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Restart {
    /// It doesn't: the app is exiting (the next start is the new version)
    No,
    /// The new version starts as this one did
    AsBefore,
    /// The new version starts hidden, in the background ([`crate::desktop::BACKGROUND_ARG`]): an app
    /// that runs on with its window hidden updated itself unseen
    Hidden,
}

/// Installs the downloaded update and restarts the app into the new version as `restart` says
/// (Windows: the installer starts it; Linux: here). On Windows this ends the process.
pub fn install_package<R: Runtime>(app: &AppHandle<R>, update: Update, package: &[u8], restart: Restart) -> Result<(), String> {
    let how = match restart {
        Restart::No => " (the app is exiting)",
        Restart::AsBefore => " and restarting",
        Restart::Hidden => " and restarting in the background",
    };
    log::info!("installing {}{how}", name_of(&update));
    let result = install_os_package(app, update, package, restart);
    match &result {
        Ok(()) => log::info!("installed"),
        Err(e) => log::error!("{e}"),
    }
    result
}

fn install_os_package<R: Runtime>(app: &AppHandle<R>, update: Update, package: &[u8], restart: Restart) -> Result<(), String> {
    let data_dir = app.try_state::<DataDir>().map(|dir| dir.path.clone());
    match Os::CURRENT {
        Os::Windows => {
            // (the installer ends this process: Keel's desktop app learns the version before it runs)
            update.verify(package).map_err(|e| format!("Can’t install the update: {e}"))?;
            // (the installer restarts the app with this process's arguments: one more for hidden)
            let update = if restart == Restart::Hidden && !started_hidden(app) { with_background_arg(app, &update)? } else { update };
            if let Some(dir) = &data_dir {
                mark_installed(dir, &update.version);
            }
            let show = shown_with_background_arg(app, restart, data_dir.as_deref());
            let result = update.restart_after_install(restart != Restart::No).install(package).map_err(|e| format!("Can’t install the update: {e}"));
            // (once the installer runs this process is gone: a cancelled installer leaves the marker,
            // which only shows the window the user just had open, within minutes)
            if result.is_err()
                && show
                && let Some(dir) = &data_dir
            {
                crate::desktop::forget_show_at_next_start(dir);
            }
            result
        }
        Os::Linux => {
            // (verified when downloaded; again here, as Tauri's install would)
            update.verify(package).map_err(|e| format!("Can’t install the update: {e}"))?;
            run_linux_installer(package, &installer_dir(app), INSTALLER_TIMEOUT)?;
            if let Some(dir) = &data_dir {
                mark_installed(dir, &update.version);
            }
            match restart {
                Restart::No => {}
                Restart::AsBefore => {
                    shown_with_background_arg(app, restart, data_dir.as_deref());
                    app.restart()
                }
                Restart::Hidden => restart_hidden(app),
            }
            Ok(())
        }
        Os::Other => Err("Updates aren’t available on this system.".into()),
    }
}

/// A restart as before while the window is shown, in a process started hidden: its arguments (passed
/// on) would start the new version hidden, so it's told to show its window. Whether it was.
fn shown_with_background_arg<R: Runtime>(app: &AppHandle<R>, restart: Restart, dir: Option<&Path>) -> bool {
    let Some(dir) = dir else { return false };
    if restart != Restart::AsBefore || !started_hidden(app) || !app.webview_windows().values().any(|w| w.is_visible().unwrap_or(false)) {
        return false;
    }
    crate::desktop::show_at_next_start(dir);
    true
}

/// Whether this process was started hidden, in the background
fn started_hidden<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.env().args_os.iter().skip(1).any(|a| a == crate::desktop::BACKGROUND_ARG)
}

/// The update again, with the background argument for the program the Windows installer restarts
/// (after its `/ARGS`, as this process's arguments)
fn with_background_arg<R: Runtime>(app: &AppHandle<R>, update: &Update) -> Result<Update, String> {
    let fail = |e: tauri_plugin_updater::Error| format!("Can’t install the update: {e}");
    let os_target = target(Os::CURRENT, std::env::consts::ARCH).ok_or("Updates aren’t available on this system.")?;
    let updater = app.updater_builder().target(os_target).installer_arg(crate::desktop::BACKGROUND_ARG).build().map_err(fail)?;
    updater.restore_update(update.raw_json.clone()).map_err(fail)?.ok_or_else(|| "Can’t install the update: it’s no longer newer.".into())
}

/// Restarts into the new version hidden, in the background: through Tauri's restart, which goes
/// through the app's exit (`RunEvent::Exit` included: e.g. an install at exit) but passes on only the
/// arguments this process was started with; the new version reads that it starts hidden from the
/// data folder ([`crate::desktop::hide_at_next_start`]). Without a data folder: the background
/// argument added, as `AppHandle::restart` does (that skips `RunEvent::Exit`).
fn restart_hidden<R: Runtime>(app: &AppHandle<R>) {
    if let Some(dir) = app.try_state::<DataDir>() {
        // (unless its arguments say so: they're passed on)
        if !started_hidden(app) {
            crate::desktop::hide_at_next_start(&dir.path);
        }
        app.request_restart();
        return;
    }
    let mut env = app.env();
    if !started_hidden(app) {
        env.args_os.push(crate::desktop::BACKGROUND_ARG.into());
    }
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || {
        handle.cleanup_before_exit();
        tauri::process::restart(&env);
    }) {
        log::error!("can't restart: {e}");
        app.restart();
    }
}

fn require_installed<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    match mode(app) {
        Mode::Installed => Ok(()),
        _ => Err("This copy of the app doesn’t update itself: download the new version from its page.".into()),
    }
}

// Keel's desktop app updates the apps while they're closed: each app writes what that takes into
// its data folder at every start (`keel-update.json`: its version, how it's installed, its program,
// its tauri.conf.json `plugins.updater`), and Keel checks, downloads, verifies (with the app's own
// key, through Tauri's updater) and runs the same installer the app would, quietly.

/// What an app writes for Keel's desktop app, in its data folder
pub const UPDATE_FILE: &str = "keel-update.json";

/// How long an app's Windows installer may run when Keel runs it
const WINDOWS_INSTALLER_TIMEOUT: Duration = Duration::from_secs(300);

/// `keel-update.json`: what Keel's desktop app needs to update the app while it's closed
#[derive(Clone, Debug, PartialEq, Serialize, serde::Deserialize)]
pub struct UpdateInfo {
    /// The file's version (1)
    pub v: u32,
    /// The installed version (after an update installed by the app or by Keel: the new one)
    pub version: String,
    pub mode: Mode,
    /// The app's program
    pub program: Option<PathBuf>,
    /// tauri.conf.json's `plugins.updater` (pubkey, endpoints, …)
    pub updater: Value,
}

/// Writes `keel-update.json` (quietly: without it, Keel just doesn't update the app)
fn write_update_info<R: Runtime>(app: &AppHandle<R>, dir: &Path) {
    let Some(updater) = app.config().plugins.0.get("updater").cloned() else { return };
    let info = UpdateInfo { v: 1, version: app.package_info().version.to_string(), mode: mode(app), program: tauri::utils::platform::current_exe().ok(), updater };
    if let Ok(text) = serde_json::to_vec_pretty(&info)
        && let Err(e) = crate::desktop::write_atomic(&dir.join(UPDATE_FILE), &text)
    {
        log::debug!("can't write {UPDATE_FILE}: {e}");
    }
}

/// Records a newly installed version in the app's `keel-update.json` (until the app writes it anew)
pub fn mark_installed(dir: &Path, version: &str) {
    if let Ok(Some(mut info)) = read_update_info(dir) {
        info.version = version.to_string();
        if let Ok(text) = serde_json::to_vec_pretty(&info) {
            let _ = crate::desktop::write_atomic(&dir.join(UPDATE_FILE), &text);
        }
    }
}

/// An app's `keel-update.json` (None: there's none, it's on a version that doesn't write it)
pub fn read_update_info(dir: &Path) -> Result<Option<UpdateInfo>, String> {
    match std::fs::read(dir.join(UPDATE_FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| format!("{UPDATE_FILE} is damaged: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Can't read {UPDATE_FILE}: {e}")),
    }
}

/// Why Keel can't update the app (None: it can): only an installed copy (see [`Mode`]) with a sound
/// `plugins.updater` (as the app itself requires), on a system the releases have
pub fn app_update_problem(info: &UpdateInfo) -> Option<String> {
    if info.v != 1 {
        return Some("It’s on a newer version than Keel knows: update Keel.".into());
    }
    if info.mode != Mode::Installed {
        return Some("This copy doesn’t update itself (it’s portable or installed another way).".into());
    }
    if target(Os::CURRENT, std::env::consts::ARCH).is_none() {
        return Some("Updates aren’t available on this system.".into());
    }
    if let Some(problem) = config_problem(Some(&info.updater), true) {
        return Some(problem);
    }
    if !info.program.as_deref().is_some_and(Path::is_file) {
        return Some("Its program isn’t where it was installed.".into());
    }
    None
}

/// Whether `candidate` is a newer version than `installed` (false if either can't be read)
pub fn is_newer(candidate: &str, installed: &str) -> bool {
    matches!((semver::Version::parse(candidate), semver::Version::parse(installed)), (Ok(c), Ok(i)) if c > i)
}

/// How long Keel waits for an app's `latest.json` or package (a stalled one mustn't hold the app)
const APP_UPDATE_TIMEOUT: Duration = Duration::from_secs(300);

/// Why Keel doesn't trust the app's `keel-update.json` (None: it does): the key must be Keel's own
/// and the releases the app's own (`name`) next to Keel's (the same owner): the file is the user's
/// to write, so it alone can't make Keel run code signed with another key
pub fn untrusted(info: &UpdateInfo, keel_updater: Option<&Value>, name: &str) -> Option<String> {
    let refused = || Some("Its update settings aren’t the ones Keel knows for it.".to_string());
    let key = |config: Option<&Value>| config.and_then(|c| c.get("pubkey")).and_then(Value::as_str).map(str::trim).map(str::to_string);
    if key(Some(&info.updater)).is_none() || key(Some(&info.updater)) != key(keel_updater) {
        return refused();
    }
    let Some(keel_releases) = releases_prefix(keel_updater) else { return refused() };
    let Some(owner) = keel_releases.strip_prefix("https://github.com/").and_then(|rest| rest.split('/').next()) else { return refused() };
    let expected = format!("https://github.com/{owner}/{name}/releases/");
    let endpoints = info.updater.get("endpoints").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if endpoints.is_empty() || !endpoints.iter().all(|e| e.as_str().and_then(github_releases).is_some_and(|prefix| prefix == expected)) {
        return refused();
    }
    None
}

/// Asks the app's `latest.json` (through Keel's own updater plugin, with the app's endpoints and
/// key) whether a version newer than the installed one is out. `name`: the app's (its releases'
/// repository). The signature binds the version through Keel's own `requireSignedVersion`
/// (the plugin's config is Keel's: its tauri.conf.json must keep it, see `config_problem`).
pub async fn check_app<R: Runtime>(keel: &AppHandle<R>, info: &UpdateInfo, name: &str) -> Result<Option<(Found, Update)>, String> {
    if let Some(problem) = app_update_problem(info).or_else(|| untrusted(info, keel.config().plugins.0.get("updater"), name)) {
        return Err(problem);
    }
    // (Keel's own updater must be on: its config is the one that checks the packages)
    state(keel).map_err(|e| format!("Keel’s own updates are off: {e}"))?;
    let os_target = target(Os::CURRENT, std::env::consts::ARCH).ok_or("Updates aren’t available on this system.")?;
    let installed = semver::Version::parse(&info.version).map_err(|e| format!("Its version {} can’t be read: {e}", info.version))?;
    check_releases(keel, &info.updater, info.program.as_deref(), installed, os_target).await
}

/// Asks an app's releases (`updater`: its endpoints and key) for a version newer than `installed`
async fn check_releases<R: Runtime>(keel: &AppHandle<R>, updater: &Value, program: Option<&Path>, installed: semver::Version, os_target: String) -> Result<Option<(Found, Update)>, String> {
    let pubkey = updater.get("pubkey").and_then(Value::as_str).unwrap_or_default().to_string();
    let endpoints = updater.get("endpoints").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let endpoints = endpoints.iter().filter_map(Value::as_str).map(|e| e.parse::<tauri::Url>().map_err(|err| format!("Its update address {e} isn’t valid: {err}"))).collect::<Result<Vec<_>, _>>()?;
    let fail = |e: tauri_plugin_updater::Error| format!("Can’t check for updates: {e}");
    let mut builder = keel
        .updater_builder()
        .endpoints(endpoints)
        .map_err(fail)?
        .pubkey(pubkey)
        .target(os_target)
        .timeout(APP_UPDATE_TIMEOUT)
        .version_comparator(move |_, release| release.version > installed);
    if let Some(program) = program {
        builder = builder.executable_path(program);
    }
    let Some(mut update) = builder.build().map_err(fail)?.check().await.map_err(fail)? else { return Ok(None) };
    // (the builder's timeout covers the check only: the download gets it here)
    update.timeout = Some(APP_UPDATE_TIMEOUT);
    let page = update.raw_json.get("page").and_then(Value::as_str).filter(|page| is_release_page(page, Some(updater))).map(str::to_string);
    let found = Found {
        version: update.version.clone(),
        display: update.raw_json.get("display_version").and_then(Value::as_str).filter(|name| is_release_name(name)).map(str::to_string),
        notes: update.body.clone(),
        date: update.raw_json.get("pub_date").and_then(Value::as_str).map(str::to_string),
        page,
    };
    Ok(Some((found, update)))
}

/// The updater settings of an app that isn't installed on this PC: its own releases next to Keel's
/// (`https://github.com/<Keel's owner>/<name>/releases/`), signed with Keel's key, as every app's is
/// (see [`untrusted`]). None: Keel's own updates aren't set up so.
pub fn new_app_updater(keel_updater: Option<&Value>, name: &str) -> Option<Value> {
    let releases = releases_prefix(keel_updater)?;
    let owner = releases.strip_prefix("https://github.com/")?.split('/').next()?;
    let pubkey = keel_updater?.get("pubkey")?.as_str()?;
    Some(serde_json::json!({ "pubkey": pubkey, "endpoints": [format!("https://github.com/{owner}/{name}/releases/latest/download/latest.json")], "requireSignedVersion": true }))
}

/// Whether Keel can install apps on this PC (its own updates work, and the apps are built for it)
pub fn installs_apps<R: Runtime>(keel: &AppHandle<R>) -> bool {
    state(keel).is_ok() && target(Os::CURRENT, std::env::consts::ARCH).is_some() && new_app_updater(keel.config().plugins.0.get("updater"), "x").is_some()
}

/// The latest release of an app that isn't installed on this PC (Keel installs it), with the settings
/// [`new_app_updater`] gives
pub async fn check_new_app<R: Runtime>(keel: &AppHandle<R>, updater: &Value) -> Result<(Found, Update), String> {
    state(keel).map_err(|e| format!("Keel’s own updates are off: {e}"))?;
    let os_target = target(Os::CURRENT, std::env::consts::ARCH).ok_or("The apps aren’t available for this system.")?;
    check_releases(keel, updater, None, semver::Version::new(0, 0, 0), os_target).await?.ok_or_else(|| "No release found.".to_string())
}

/// Installs an app that isn't installed on this PC with its installer (already downloaded and
/// verified: [`download_app`]): for the current user, quietly, without starting it
pub async fn install_new_app(update: &Update, package: Vec<u8>, cache: &Path) -> Result<(), String> {
    update.verify(&package).map_err(|e| format!("Can’t install it: {e}"))?;
    let cache = cache.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || match Os::CURRENT {
        Os::Linux => run_linux_installer(&package, &cache, INSTALLER_TIMEOUT),
        Os::Windows => run_windows_installer_with(&package, &cache, WINDOWS_INSTALLER_TIMEOUT, &["/S"]),
        Os::Other => Err("The apps aren’t available for this system.".into()),
    })
    .await
    .map_err(|e| format!("Can’t install it: {e}"))?
}

/// Where an app's installer put its program for the current user (Linux `~/.local/bin/<binary>`;
/// Windows `%LOCALAPPDATA%\<Name>\<Name>.exe`, next to its uninstaller), if it's there
pub fn installed_program(os: Os, name: &str, home: Option<&Path>, local_app_data: Option<&Path>) -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = match os {
        Os::Linux => home.map(|h| vec![h.join(".local/bin").join(name.to_lowercase())]).unwrap_or_default(),
        Os::Windows => local_app_data.map(|d| [format!("{name}.exe"), format!("{}.exe", name.to_lowercase())].iter().map(|exe| d.join(name).join(exe)).collect()).unwrap_or_default(),
        Os::Other => Vec::new(),
    };
    candidates.into_iter().find(|p| p.is_file())
}

/// Writes `keel-update.json` for an app Keel just installed (until the app writes it itself at its
/// first start), so Keel updates it from then on
pub fn write_new_app_info(dir: &Path, version: &str, program: Option<PathBuf>, updater: Value) -> Result<(), String> {
    let info = UpdateInfo { v: 1, version: version.to_string(), mode: Mode::Installed, program, updater };
    let text = serde_json::to_vec_pretty(&info).map_err(|e| e.to_string())?;
    crate::desktop::write_atomic(&dir.join(UPDATE_FILE), &text).map_err(|e| format!("Can’t write {UPDATE_FILE}: {e}"))
}

/// Downloads the app's update; Tauri's updater verifies its signature (with the app's key, which is
/// Keel's) on the way
pub async fn download_app(update: &Update) -> Result<Vec<u8>, String> {
    let package = update.download(|_, _| {}, || {}).await.map_err(|e| format!("Can’t download the update: {e}"))?;
    update.verify(&package).map_err(|e| format!("Can’t install the update: {e}"))?;
    Ok(package)
}

/// The app's Keel module of the update (its data format and merge: latest.json's `keel_module`,
/// signed with the version like the packages), downloaded and verified; None if the release has
/// none (a release from before 2026-12-14). Keel writes it into the app's data folder once the
/// update is installed, so it syncs the closed app's data with the new version's code at once.
pub async fn download_module(update: &Update) -> Result<Option<Vec<u8>>, String> {
    let Some(entry) = update.raw_json.get("keel_module") else { return Ok(None) };
    let fail = |e: String| format!("Can’t download its Keel module: {e}");
    // (from the app's own releases, as its package)
    let releases = github_releases(update.download_url.as_str()).ok_or_else(|| fail("its package isn’t from a release".into()))?;
    // (checked as parsed: the parser resolves dots, also percent-encoded ones)
    let url: tauri::Url = entry.get("url").and_then(Value::as_str).ok_or_else(|| fail("no address".into()))?.parse().map_err(|e| fail(format!("{e}")))?;
    if !url.as_str().starts_with(&releases) {
        return Err(fail("not from the app’s releases".into()));
    }
    let signature = entry.get("signature").and_then(Value::as_str).ok_or_else(|| fail("no signature".into()))?;
    // (the update's own download and check, for this file: the app's key, the version signed)
    let mut module = update.clone();
    module.download_url = url;
    module.signature = signature.to_string();
    let bytes = module.download(|_, _| {}, || {}).await.map_err(|e| fail(e.to_string()))?;
    module.verify(&bytes).map_err(|e| fail(e.to_string()))?;
    if !crate::desktop::module::is_module(&bytes) {
        return Err(fail("it isn’t one".into()));
    }
    Ok(Some(bytes))
}

/// Runs the app's installer (the verified `package` of `update`) quietly: the caller made sure the
/// app is closed; `cache` is Keel's own folder for the installer while it runs. Records the new
/// version in the app's `keel-update.json` (`dir`).
pub async fn install_app(update: &Update, package: Vec<u8>, dir: &Path, cache: &Path) -> Result<(), String> {
    update.verify(&package).map_err(|e| format!("Can’t install the update: {e}"))?;
    let cache = cache.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || match Os::CURRENT {
        Os::Linux => run_linux_installer(&package, &cache, INSTALLER_TIMEOUT),
        Os::Windows => run_windows_installer(&package, &cache, WINDOWS_INSTALLER_TIMEOUT),
        Os::Other => Err("Updates aren’t available on this system.".into()),
    })
    .await
    .map_err(|e| format!("Can’t install the update: {e}"))??;
    mark_installed(dir, &update.version);
    Ok(())
}

/// Runs an app's NSIS installer (already verified) quietly as an update (`/S /UPDATE`: into the
/// folder it's installed in, without starting the app), waits for it (at most `timeout`), removes it
fn run_windows_installer(setup: &[u8], dir: &Path, timeout: Duration) -> Result<(), String> {
    run_windows_installer_with(setup, dir, timeout, &["/S", "/UPDATE"])
}

/// Runs an app's NSIS installer (already verified) with `args`, waits for it (at most `timeout`), removes it
fn run_windows_installer_with(setup: &[u8], dir: &Path, timeout: Duration, args: &[&str]) -> Result<(), String> {
    use std::io::Write;
    let fail = |e: std::io::Error| format!("Can’t run the installer: {e}");
    std::fs::create_dir_all(dir).map_err(fail)?;
    let path = dir.join(format!("update-{}-setup.exe", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let result = (|| {
        // (a new file: never one someone else put there)
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&path).map_err(fail)?;
        file.write_all(setup).and_then(|()| file.sync_all()).map_err(fail)?;
        drop(file);
        let mut child = std::process::Command::new(&path).args(args).stdin(std::process::Stdio::null()).spawn().map_err(fail)?;
        let deadline = Instant::now() + timeout;
        let status = loop {
            if let Some(status) = child.try_wait().map_err(fail)? {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("The installer didn’t finish within {timeout:?}."));
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        if status.success() { Ok(()) } else { Err(format!("The installer failed ({status}).")) }
    })();
    let _ = std::fs::remove_file(&path);
    result
}

// Commands keel/updates invokes (async: they never block the window).

/// How this copy gets new versions, its version, and why updates are off (if they are).
#[tauri::command]
pub fn updater_status(app: AppHandle) -> Status {
    status(&app)
}

/// Asks for a newer version: null if there is none.
#[tauri::command(async)]
pub async fn updater_check(app: AppHandle) -> Result<Option<Found>, String> {
    if matches!(mode(&app), Mode::Development | Mode::Unsupported) {
        return Ok(None);
    }
    check(&app).await
}

/// Downloads (and verifies) the update the last check found, without installing it.
#[tauri::command(async)]
pub async fn updater_download(app: AppHandle) -> Result<(), String> {
    require_installed(&app)?;
    download(&app).await
}

/// Installs the update the last check found and restarts the app into it. `hidden`: the new version
/// starts hidden, in the background (an app that runs on with its window hidden updated unseen).
#[tauri::command(async)]
pub async fn updater_install(app: AppHandle, hidden: Option<bool>) -> Result<(), String> {
    require_installed(&app)?;
    download(&app).await?;
    let (update, package) = take_downloaded(&app).ok_or("No update to install: check first.")?;
    install_package(&app, update, &package, if hidden == Some(true) { Restart::Hidden } else { Restart::AsBefore })
}

/// Whether the downloaded update installs when the app exits (automatic updates).
#[tauri::command]
pub fn updater_install_on_exit(app: AppHandle, enabled: bool) -> Result<(), String> {
    require_installed(&app)?;
    log::info!("install the update when the app exits: {enabled}");
    state(&app)?.lock().on_exit = enabled;
    Ok(())
}

/// Opens the release page of the update the last check found in the browser (a copy that doesn't
/// update itself is downloaded there). Only a page of the app's own releases.
#[tauri::command]
pub fn updater_open_page(app: AppHandle) -> Result<(), String> {
    let page = state(&app)?.lock().update.as_ref().and_then(|update| page_of(&app, update)).ok_or("No release page: check first.")?;
    open_in_browser(&page).map_err(|e| format!("Can’t open {page}: {e}"))
}

/// Opens an https page in the default browser, without waiting for it.
fn open_in_browser(url: &str) -> std::io::Result<()> {
    if !url.starts_with("https://") {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not an https page"));
    }
    #[cfg(windows)]
    let mut command = {
        // (rundll32's URL handler: unlike `cmd /c start`, no shell parsing of the URL)
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut command = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    let mut child = command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn()?;
    // (waited for in the background: no zombie process left until the app exits)
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Installs a downloaded update when the app exits, if keel/updates asked for it (automatic updates).
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("keel-updater")
        .on_event(|app, event| {
            if let RunEvent::Exit = event {
                // (being uninstalled: an update would install it again)
                if crate::uninstall::under_way(app) {
                    return crate::uninstall::at_exit(app);
                }
                let wanted = app.try_state::<UpdaterState>().is_some_and(|state| state.lock().on_exit);
                if wanted && let Some((update, package)) = take_downloaded(app) {
                    // (install_package logs how it went)
                    let _ = install_package(app, update, &package, Restart::No);
                }
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const RELEASE: &str = "2026.1130.7";

    fn update_info(program: Option<PathBuf>) -> UpdateInfo {
        UpdateInfo {
            v: 1,
            version: RELEASE.into(),
            mode: Mode::Installed,
            program,
            updater: json!({ "pubkey": "key", "endpoints": ["https://github.com/Matze64x/Discipline/releases/latest/download/latest.json"], "requireSignedVersion": true }),
        }
    }

    #[test]
    fn keel_updates_only_an_installed_copy_with_a_sound_updater() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("discipline");
        std::fs::write(&program, b"").unwrap();
        let supported = target(Os::CURRENT, std::env::consts::ARCH).is_some();
        assert_eq!(app_update_problem(&update_info(Some(program.clone()))).is_none(), supported);
        if !supported {
            return;
        }
        assert!(app_update_problem(&UpdateInfo { mode: Mode::Portable, ..update_info(Some(program.clone())) }).is_some());
        assert!(app_update_problem(&UpdateInfo { v: 2, ..update_info(Some(program.clone())) }).unwrap().contains("update Keel"));
        assert!(app_update_problem(&update_info(Some(dir.path().join("gone")))).is_some());
        let mut http = update_info(Some(program.clone()));
        http.updater["endpoints"] = json!(["http://example.com/latest.json"]);
        assert!(app_update_problem(&http).is_some());
        let mut dangerous = update_info(Some(program));
        dangerous.updater["dangerousInsecureTransportProtocol"] = json!(true);
        assert!(app_update_problem(&dangerous).is_some());
    }

    #[test]
    fn keel_trusts_only_its_own_key_and_the_apps_own_releases() {
        let keel = json!({ "pubkey": "key", "endpoints": ["https://github.com/Matze64x/Keel/releases/latest/download/latest.json"], "requireSignedVersion": true });
        let info = update_info(None);
        assert_eq!(untrusted(&info, Some(&keel), "Discipline"), None);
        // another app's releases, another owner, another key, no endpoint
        assert!(untrusted(&info, Some(&keel), "CashGuard").is_some());
        let mut other_owner = info.clone();
        other_owner.updater["endpoints"] = json!(["https://github.com/someone/Discipline/releases/latest/download/latest.json"]);
        assert!(untrusted(&other_owner, Some(&keel), "Discipline").is_some());
        let mut second = info.clone();
        second.updater["endpoints"] = json!(["https://github.com/Matze64x/Discipline/releases/latest/download/latest.json", "https://example.com/latest.json"]);
        assert!(untrusted(&second, Some(&keel), "Discipline").is_some());
        let mut key = info.clone();
        key.updater["pubkey"] = json!("other");
        assert!(untrusted(&key, Some(&keel), "Discipline").is_some());
        let mut none = info.clone();
        none.updater["endpoints"] = json!([]);
        assert!(untrusted(&none, Some(&keel), "Discipline").is_some());
        assert!(untrusted(&info, None, "Discipline").is_some());
    }

    #[test]
    fn a_newer_versions_mode_reads_as_unknown() {
        let mut value = serde_json::to_value(update_info(None)).unwrap();
        value["mode"] = json!("someday");
        assert_eq!(serde_json::from_value::<UpdateInfo>(value).unwrap().mode, Mode::Unknown);
    }

    #[test]
    fn newer_versions() {
        assert!(is_newer("2026.1201.3", "2026.1130.7"));
        assert!(is_newer("2026.1130.10", "2026.1130.9"));
        assert!(!is_newer("2026.1130.7", "2026.1130.7"));
        assert!(!is_newer("2026.1130.6", "2026.1130.7"));
        assert!(!is_newer("x", "2026.1130.7"));
    }

    #[test]
    fn the_update_file_round_trips_and_takes_a_newly_installed_version() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_update_info(dir.path()).unwrap(), None);
        let info = update_info(Some(PathBuf::from("/home/me/.local/bin/discipline")));
        std::fs::write(dir.path().join(UPDATE_FILE), serde_json::to_vec(&info).unwrap()).unwrap();
        assert_eq!(read_update_info(dir.path()).unwrap(), Some(info.clone()));
        mark_installed(dir.path(), "2026.1201.3");
        assert_eq!(read_update_info(dir.path()).unwrap().unwrap().version, "2026.1201.3");
        // (the mode as the app writes it: lowercase)
        assert!(std::fs::read_to_string(dir.path().join(UPDATE_FILE)).unwrap().contains("\"installed\""));
        std::fs::write(dir.path().join(UPDATE_FILE), b"{").unwrap();
        assert!(read_update_info(dir.path()).is_err());
    }

    fn linux<'a>(exe: &'a Path, home: Option<&'a Path>) -> Installation<'a> {
        Installation { os: Os::Linux, arch: "x86_64", exe: Some(exe), binary: "discipline", version: RELEASE, portable: false, home, debug: false }
    }

    #[test]
    fn release_names() {
        for name in ["2026-11-30 abc1234", "2027-01-05 0123456789abcdef0123456789abcdef01234567"] {
            assert!(is_release_name(name), "{name}");
        }
        for name in ["", "2026.1130.7", "2026-11-30", "2026-11-30 abc", "2026-11-30 ABC1234", "2026-11-30  abc1234", "2026-11-30 abc1234 next", "unknown", "2026-11-30 abc1234\n", "2026-1-30 abc1234"] {
            assert!(!is_release_name(name), "{name}");
        }
    }

    #[test]
    fn release_versions() {
        for version in ["2026.1130.7", "2027.105.12", "2026.1201.0", "2030.1231.123456"] {
            assert!(is_release_version(version), "{version}");
        }
        for version in ["0.1.0", "1.2.3", "2026.1130", "2026.1130.7.1", "2026.1300.1", "2026.1132.1", "2026.100.1", "2026.01130.7", "2026.1130.07", "2026.1130.x", "1999.1130.1", "", "2026.1130.7-beta"] {
            assert!(!is_release_version(version), "{version}");
        }
    }

    #[test]
    fn modes() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        let installed = bin.join("discipline");
        let h = Some(home.path());
        assert_eq!(mode_of(linux(&installed, h)), Mode::Installed);
        assert_eq!(mode_of(linux(&home.path().join("Downloads/discipline"), h)), Mode::Other);
        assert_eq!(mode_of(linux(Path::new("/usr/bin/discipline"), h)), Mode::Other);
        assert_eq!(mode_of(linux(&installed, None)), Mode::Other);
        // another program's name in ~/.local/bin (a copy the installer didn't put there)
        assert_eq!(mode_of(linux(&bin.join("discipline-test"), h)), Mode::Other);
        // built locally (scripts/desktop.sh install: tauri.conf.json's version): never updates itself
        assert_eq!(mode_of(Installation { version: "0.1.0", ..linux(&installed, h) }), Mode::Other);
        // the portable folder wins (a portable copy put into ~/.local/bin stays portable)
        assert_eq!(mode_of(Installation { portable: true, ..linux(&installed, h) }), Mode::Portable);
        assert_eq!(mode_of(Installation { portable: true, version: "0.1.0", ..linux(&installed, h) }), Mode::Portable);
        assert_eq!(mode_of(Installation { debug: true, ..linux(&installed, h) }), Mode::Development);
        assert_eq!(mode_of(Installation { exe: None, ..linux(&installed, h) }), Mode::Other);
        assert_eq!(mode_of(Installation { os: Os::Other, ..linux(&installed, h) }), Mode::Unsupported);
        // (the releases have x86_64 only)
        assert_eq!(mode_of(Installation { arch: "aarch64", ..linux(&installed, h) }), Mode::Unsupported);

        // ~/.local/bin as a link (the program's path is the canonical one)
        #[cfg(unix)]
        {
            let real = home.path().join("real-bin");
            std::fs::create_dir_all(&real).unwrap();
            std::fs::create_dir_all(home.path().join(".local")).unwrap();
            std::os::unix::fs::symlink(&real, &bin).unwrap();
            assert_eq!(mode_of(linux(&real.join("discipline"), h)), Mode::Installed);
        }

        // Windows: the installer's folder has its uninstaller
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("Discipline.exe");
        let windows = Installation { os: Os::Windows, ..linux(&exe, h) };
        assert_eq!(mode_of(windows), Mode::Other);
        std::fs::write(dir.path().join("uninstall.exe"), "").unwrap();
        assert_eq!(mode_of(windows), Mode::Installed);
        assert_eq!(mode_of(Installation { version: "0.1.0", ..windows }), Mode::Other);
        assert_eq!(mode_of(Installation { portable: true, ..windows }), Mode::Portable);
    }

    #[test]
    fn targets() {
        assert_eq!(target(Os::Linux, "x86_64").as_deref(), Some("linux-x86_64-installer"));
        assert_eq!(target(Os::Windows, "x86_64").as_deref(), Some("windows-x86_64-nsis"));
        assert_eq!(target(Os::Linux, "aarch64"), None);
        assert_eq!(target(Os::Windows, "x86"), None);
        assert_eq!(target(Os::Other, "x86_64"), None);
    }

    fn good() -> Value {
        json!({
            "pubkey": "dW50cnVzdGVk",
            "endpoints": ["https://github.com/Matze64x/Discipline/releases/latest/download/latest.json"],
            "requireSignedVersion": true,
        })
    }

    fn with(change: Value) -> Value {
        let mut config = good();
        for (key, value) in change.as_object().unwrap() {
            if value.is_null() {
                config.as_object_mut().unwrap().remove(key);
            } else {
                config[key] = value.clone();
            }
        }
        config
    }

    #[test]
    fn the_configuration_is_checked() {
        assert_eq!(config_problem(Some(&good()), true), None);
        assert_eq!(config_problem(Some(&with(json!({"dangerousInsecureTransportProtocol": false}))), true), None);
        let off = |config: Value, release: bool| config_problem(Some(&config), release).unwrap_or_default();
        assert_eq!(config_problem(None, true).as_deref(), Some("Updates are switched off: tauri.conf.json’s plugins.updater is missing."));
        assert!(off(with(json!({"pubkey": null})), true).contains("has no pubkey"));
        assert!(off(with(json!({"pubkey": " "})), true).contains("has no pubkey"));
        assert!(off(with(json!({"requireSignedVersion": null})), true).contains("requireSignedVersion"));
        assert!(off(with(json!({"requireSignedVersion": false})), true).contains("requireSignedVersion"));
        assert!(off(with(json!({"endpoints": []})), true).contains("has no endpoints"));
        let http = with(json!({"endpoints": ["http://127.0.0.1:5459/latest.json"], "dangerousInsecureTransportProtocol": true}));
        assert!(off(http.clone(), true).contains("isn’t https"));
        assert!(off(with(json!({"dangerousAcceptInvalidCerts": true})), true).contains("has dangerousAcceptInvalidCerts"));
        // a debug build (the tests' local server)
        assert_eq!(config_problem(Some(&http), false), None);
        assert!(off(with(json!({"requireSignedVersion": false})), false).contains("requireSignedVersion"));
    }

    #[test]
    fn a_new_app_is_installed_from_its_own_releases_next_to_keels_with_keels_key() {
        let keel = json!({ "pubkey": "key", "endpoints": ["https://github.com/Matze64x/Keel/releases/latest/download/latest.json"], "requireSignedVersion": true });
        let updater = new_app_updater(Some(&keel), "Cogito").unwrap();
        assert_eq!(updater, json!({ "pubkey": "key", "endpoints": ["https://github.com/Matze64x/Cogito/releases/latest/download/latest.json"], "requireSignedVersion": true }));
        // (what Keel trusts for updates later: the same)
        let info = UpdateInfo { v: 1, version: "1.0.0".into(), mode: Mode::Installed, program: None, updater };
        assert_eq!(untrusted(&info, Some(&keel), "Cogito"), None);
        assert_eq!(new_app_updater(None, "Cogito"), None);
        assert_eq!(new_app_updater(Some(&json!({ "pubkey": "key", "endpoints": ["https://example.com/latest.json"] })), "Cogito"), None);
    }

    #[test]
    fn the_installed_program_is_found_where_the_installers_put_it() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(installed_program(Os::Linux, "Cogito", Some(home.path()), None), None);
        std::fs::create_dir_all(home.path().join(".local/bin")).unwrap();
        std::fs::write(home.path().join(".local/bin/cogito"), "").unwrap();
        assert_eq!(installed_program(Os::Linux, "Cogito", Some(home.path()), None), Some(home.path().join(".local/bin/cogito")));
        let local = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(local.path().join("Cogito")).unwrap();
        std::fs::write(local.path().join("Cogito/Cogito.exe"), "").unwrap();
        assert_eq!(installed_program(Os::Windows, "Cogito", None, Some(local.path())), Some(local.path().join("Cogito/Cogito.exe")));
        assert_eq!(installed_program(Os::Other, "Cogito", Some(home.path()), Some(local.path())), None);
    }

    #[test]
    fn a_new_apps_update_info_is_written_for_keel() {
        let dir = tempfile::tempdir().unwrap();
        write_new_app_info(dir.path(), "2026.1215.3", None, json!({ "pubkey": "key" })).unwrap();
        let info = read_update_info(dir.path()).unwrap().unwrap();
        assert_eq!((info.version.as_str(), info.mode), ("2026.1215.3", Mode::Installed));
    }

    #[test]
    fn only_the_apps_own_release_pages_open() {
        let config = good();
        let c = Some(&config);
        assert!(is_release_page("https://github.com/Matze64x/Discipline/releases/tag/v2026.1130.7", c));
        assert!(!is_release_page("https://github.com/Matze64x/Cogito/releases/tag/v2026.1130.7", c));
        assert!(!is_release_page("https://github.com/Matze64x/Discipline/issues", c));
        assert!(!is_release_page("https://example.com/Matze64x/Discipline/releases/", c));
        assert!(!is_release_page("https://github.com/Matze64x/Discipline/releases/../../evil", c));
        assert!(!is_release_page("https://github.com/Matze64x/Discipline/releases/tag/v1 --flag", c));
        assert!(!is_release_page("https://github.com/Matze64x/Discipline/releases/tag/v1?x=\"", c));
        // an endpoint that isn't a GitHub release: nothing opens
        let other = with(json!({"endpoints": ["https://example.com/latest.json"]}));
        assert!(!is_release_page("https://github.com/Matze64x/Discipline/releases/tag/v1", Some(&other)));
        assert!(!is_release_page("https://github.com/Matze64x/Discipline/releases/tag/v1", None));
    }

    #[cfg(unix)]
    #[test]
    fn runs_the_installer_quietly_and_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        // (as the apps' installer: finds itself by $0)
        let script = b"#!/bin/sh\necho installing\ncp \"$0\" \"$(dirname \"$0\")/ran.sh\"\n";
        run_linux_installer(script, dir.path(), INSTALLER_TIMEOUT).unwrap();
        assert_eq!(std::fs::read(dir.path().join("ran.sh")).unwrap(), script);
        let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from("ran.sh")]);
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_installer_reports_its_last_words() {
        let dir = tempfile::tempdir().unwrap();
        let error = run_linux_installer(b"echo one >&2\necho 'no space left' >&2\nexit 3\n", dir.path(), INSTALLER_TIMEOUT).unwrap_err();
        assert!(error.starts_with("The installer failed ("), "{error}");
        assert!(error.ends_with(": no space left"), "{error}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_hanging_installer_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let started = Instant::now();
        let error = run_linux_installer(b"sleep 30\n", dir.path(), Duration::from_millis(300)).unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(error, "The installer didn’t finish within 300ms.");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
