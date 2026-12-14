//! The desktop app's shell: one instance at a time, the file commands keel/desktop invokes
//! (`read_file`, `write_file`, `read_file_bytes`, `write_file_bytes`, `file_exists`,
//! `data_location`), Tauri's dialog plugin, the data
//! folder (portable mode), the main window, and the log (tauri-plugin-log: the newest records in
//! memory for keel/log, command `keel_log`; debug builds also print them).
//!
//! ```text
//! pub const KEEL: keel::Config = keel::Config { desktop: keel::desktop::Config { … }, sync: keel::sync::Config { … } };
//!
//! pub fn run() {
//!     keel::desktop::builder(&KEEL).run(tauri::generate_context!()).expect("error while running the Discipline desktop app");
//! }
//! ```

pub mod data_dir;
pub mod files;
pub mod lock;
pub mod log_buffer;
pub mod module;
pub mod settings;
pub mod store;

pub use data_dir::DataDir;
pub use files::{write_atomic, write_private};

use tauri::{App, Builder, Manager, WebviewWindowBuilder, Wry};

/// The app's names for the desktop shell: literal values, as on users' devices.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    /// The folder next to the program that makes it portable, e.g. `"Discipline-data"`. Never
    /// change it: a portable copy's data is in that folder. Empty: never portable (Keel's desktop
    /// app, which starts at login, sits in the tray and finds the installed apps).
    pub portable_dir: &'static str,
}

/// What a desktop app is started with to run hidden, in the background (Keel's desktop app: at
/// login, or started by an app Keel syncs for); a second instance started so leaves the first as it is
pub const BACKGROUND_ARG: &str = "--background";

/// In the data folder: the app restarts into an update while its window is shown, but with
/// [`BACKGROUND_ARG`] (this process was started hidden, and a restart passes its arguments on): the
/// new version shows its window. Holds when it was written (seconds); an old one is ignored.
const SHOW_FILE: &str = "keel-show-at-start";
/// How long [`SHOW_FILE`] (and [`HIDE_FILE`]) holds: the restart right after the install, not a start days later
const SHOW_FOR_SECS: u64 = 10 * 60;
/// In the data folder: the app restarts into an update in the background, through Tauri's restart
/// (which goes through the app's exit, `RunEvent::Exit` included, but passes on only the arguments it
/// was started with): the new version starts hidden. Holds when it was written (seconds).
const HIDE_FILE: &str = "keel-hide-at-start";

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// The next start (a restart into an update, in a moment) shows the window, even if started hidden
pub fn show_at_next_start(dir: &std::path::Path) {
    if let Err(e) = write_atomic(&dir.join(SHOW_FILE), now_secs().to_string().as_bytes()) {
        log::warn!("can't write {SHOW_FILE}: {e}");
    }
}

/// Forgets [`show_at_next_start`] (the restart didn't happen)
pub fn forget_show_at_next_start(dir: &std::path::Path) {
    let _ = std::fs::remove_file(dir.join(SHOW_FILE));
}

/// This process was started hidden, in the background: with [`BACKGROUND_ARG`], or by a restart
/// into an update in the background ([`hide_at_next_start`]); set by [`setup`]
static STARTED_HIDDEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether this process was started hidden, in the background (with [`BACKGROUND_ARG`], or by a
/// restart into an update in the background, whose arguments don't say so)
pub fn started_hidden() -> bool {
    STARTED_HIDDEN.load(std::sync::atomic::Ordering::Relaxed) || std::env::args().any(|a| a == BACKGROUND_ARG)
}

/// The next start (a restart into an update, in a moment) is hidden, in the background
pub fn hide_at_next_start(dir: &std::path::Path) {
    if let Err(e) = write_atomic(&dir.join(HIDE_FILE), now_secs().to_string().as_bytes()) {
        log::warn!("can't write {HIDE_FILE}: {e}");
    }
}

/// Whether this start is hidden although started without [`BACKGROUND_ARG`] ([`hide_at_next_start`],
/// recently); forgets it either way
fn take_hide_at_start(dir: &std::path::Path) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join(HIDE_FILE)) else { return false };
    let _ = std::fs::remove_file(dir.join(HIDE_FILE));
    text.trim().parse::<u64>().is_ok_and(|at| now_secs().saturating_sub(at) <= SHOW_FOR_SECS)
}

/// Whether this start shows the window although started hidden ([`show_at_next_start`], recently);
/// forgets it either way
fn take_show_at_start(dir: &std::path::Path) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join(SHOW_FILE)) else { return false };
    forget_show_at_next_start(dir);
    text.trim().parse::<u64>().is_ok_and(|at| now_secs().saturating_sub(at) <= SHOW_FOR_SECS)
}

/// A Tauri builder with Keel's parts: the single-instance plugin (registered first, as it must
/// be), the dialog plugin, sync's state (feature `sync`), Keel's commands, and the setup (the data
/// folder, the main window, and with feature `updater` the updater). The app adds its own plugins and state, and runs it with its
/// `tauri::generate_context!()`.
///
/// Its own commands: `.invoke_handler(keel::generate_handler![my_command])` (which keeps Keel's).
/// Its own setup: `.setup(|app| { keel::desktop::setup(app, &KEEL)?; …; Ok(()) })` (a second
/// `.setup` replaces this one).
pub fn builder(config: &'static crate::Config) -> Builder<Wry> {
    let builder = Builder::default()
        // a second instance would keep its own copy of the data; focus the running one instead
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // (one started hidden, e.g. by an app for Keel, leaves the running one as it is)
            if args.iter().any(|a| a == BACKGROUND_ARG) {
                return;
            }
            if let Some(window) = main_label(app).and_then(|label| app.get_webview_window(&label)) {
                // (shown too: Keel's desktop app may run hidden, in the background)
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init());
    #[cfg(feature = "sync")]
    let builder = builder.manage(crate::sync::SyncService::new(config.sync));
    builder.invoke_handler(crate::generate_handler![]).setup(move |app| setup(app, config))
}

/// The log: the newest records in memory for keel/log (`log_buffer`, command `keel_log`), and in a
/// debug build stdout. An app that set a logger of its own keeps it (Keel's buffer stays empty then).
fn setup_log(app: &mut App<Wry>) -> Result<(), Box<dyn std::error::Error>> {
    use tauri_plugin_log::{Target, TargetKind};
    let mut builder = tauri_plugin_log::Builder::new()
        .clear_targets()
        .level(log::LevelFilter::Info)
        // (the message as it is: each target formats it itself)
        .format(|out, message, _| out.finish(format_args!("{message}")))
        .target(Target::new(TargetKind::Dispatch(log_buffer::dispatch())));
    if cfg!(debug_assertions) {
        builder = builder.target(Target::new(TargetKind::Stdout).format(|out, message, record| out.finish(format_args!("[{}][{}] {message}", record.target(), record.level()))));
    }
    let (plugin, level, logger) = builder.split(app.handle())?;
    app.handle().plugin(plugin)?;
    if tauri_plugin_log::attach_logger(level, logger).is_err() {
        eprintln!("keel: a logger is set already; keel/log won't have the desktop app's lines");
    }
    Ok(())
}

/// The main window: the first in tauri.conf.json (`"create": false`: it's created here).
fn main_label<M: Manager<Wry>>(app: &M) -> Option<String> {
    app.config().app.windows.first().map(|w| w.label.clone())
}

/// What `builder` does at setup (the data folder, the main window, and with feature `updater` the
/// updater): for an app that has a setup of its own, called first in it.
pub fn setup(app: &mut App<Wry>, config: &crate::Config) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(feature = "sync")]
    str0m::crypto::from_feature_flags().install_process_default();
    setup_log(app)?;
    log::info!("{} {} started", app.package_info().name, app.package_info().version);
    let data_dir = data_dir::resolve(config.desktop.portable_dir, app.path().app_data_dir().ok());
    let webview_dir = data_dir.as_ref().and_then(DataDir::webview);
    let shown_after_restart = data_dir.as_ref().is_some_and(|dir| take_show_at_start(&dir.path));
    let hidden_after_restart = data_dir.as_ref().is_some_and(|dir| take_hide_at_start(&dir.path));
    if hidden_after_restart {
        STARTED_HIDDEN.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    // (before the window exists, so its first commands find it)
    if let Some(dir) = data_dir {
        // (held while the app runs: Keel's desktop app changes its files only while it's closed)
        if let Some(lock) = lock::hold(&dir.path) {
            app.manage(lock);
        }
        // (the app's merge logic, for Keel's desktop app)
        module::setup(app.handle(), &dir.path);
        // (Keel's desktop app talks to the running app through this)
        #[cfg(feature = "sync")]
        crate::sync::local::setup(app.handle(), &dir.path);
        app.manage(dir);
    }
    // the window is created here (`create: false` in tauri.conf.json): the portable version
    // needs its webview storage in the portable folder
    let window_config = app.config().app.windows.first().ok_or("tauri.conf.json has no window")?.clone();
    let mut window = WebviewWindowBuilder::from_config(app.handle(), &window_config)?;
    if let Some(dir) = webview_dir {
        window = window.data_directory(dir);
    }
    // (started hidden, in the background: never shown, not even for a moment; unless it restarted
    // into an update while shown)
    if (std::env::args().any(|a| a == BACKGROUND_ARG) || hidden_after_restart) && !shown_after_restart {
        window = window.visible(false);
    }
    window.build()?;
    // Tauri's updater (configured by tauri.conf.json's plugins.updater: without a sound one, updates
    // are off and the app starts anyway) and Keel's, which installs an update when the app exits
    #[cfg(feature = "updater")]
    crate::updater::setup(app.handle())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restart_while_shown_shows_the_window_once_and_only_soon_after() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!take_show_at_start(dir.path()));
        show_at_next_start(dir.path());
        assert!(take_show_at_start(dir.path()));
        // (once: the start after that is hidden again)
        assert!(!take_show_at_start(dir.path()));
        // (an old one, e.g. the restart didn't happen: a start at login days later stays hidden)
        std::fs::write(dir.path().join(SHOW_FILE), (now_secs() - SHOW_FOR_SECS - 1).to_string()).unwrap();
        assert!(!take_show_at_start(dir.path()));
        assert!(!dir.path().join(SHOW_FILE).exists());
        show_at_next_start(dir.path());
        forget_show_at_next_start(dir.path());
        assert!(!take_show_at_start(dir.path()));
    }

    #[test]
    fn a_restart_in_the_background_starts_hidden_once_and_only_soon_after() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!take_hide_at_start(dir.path()));
        hide_at_next_start(dir.path());
        assert!(take_hide_at_start(dir.path()));
        assert!(!take_hide_at_start(dir.path()));
        std::fs::write(dir.path().join(HIDE_FILE), (now_secs() - SHOW_FOR_SECS - 1).to_string()).unwrap();
        assert!(!take_hide_at_start(dir.path()));
        assert!(!dir.path().join(HIDE_FILE).exists());
    }
}
