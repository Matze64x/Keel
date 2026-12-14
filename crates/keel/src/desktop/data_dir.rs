//! Where the app keeps its own data: the webview's storage with the working copy and settings, and
//! sync's state (`sync.json`).
//!
//! Normally that's the system's app data directory (from the app's identifier). A folder named
//! after the app (`Config::portable_dir`, e.g. `Discipline-data`) next to the program makes it
//! portable: everything goes into that folder instead, so the program and its data can be carried
//! around together (e.g. on a USB stick).

use std::path::{Path, PathBuf};

/// The app's data directory, managed as Tauri state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DataDir {
    pub path: PathBuf,
    pub portable: bool,
}

impl DataDir {
    /// Only set for the portable version: the installed one keeps the webview's default location.
    pub fn webview(&self) -> Option<PathBuf> {
        self.portable.then(|| self.path.join("webview"))
    }
}

/// The folder the program was started from.
fn program_dir() -> Option<PathBuf> {
    std::env::current_exe().ok()?.parent().map(Path::to_path_buf)
}

/// The portable data folder `portable_dir` in `dir`, if there is one (`portable_dir` empty: never).
pub fn portable_in(dir: &Path, portable_dir: &str) -> Option<PathBuf> {
    if portable_dir.is_empty() {
        return None;
    }
    let candidate = dir.join(portable_dir);
    candidate.is_dir().then_some(candidate)
}

/// The portable folder next to the program if there is one, else the app data directory.
pub fn resolve(portable_dir: &str, app_data_dir: Option<PathBuf>) -> Option<DataDir> {
    if let Some(path) = program_dir().as_deref().and_then(|dir| portable_in(dir, portable_dir)) {
        return Some(DataDir { path, portable: true });
    }
    app_data_dir.map(|path| DataDir { path, portable: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PORTABLE_DIR: &str = "Discipline-data";

    #[test]
    fn portable_only_with_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(portable_in(dir.path(), PORTABLE_DIR), None);
        // a file of that name doesn't count
        std::fs::write(dir.path().join(PORTABLE_DIR), "").unwrap();
        assert_eq!(portable_in(dir.path(), PORTABLE_DIR), None);
        std::fs::remove_file(dir.path().join(PORTABLE_DIR)).unwrap();
        std::fs::create_dir(dir.path().join(PORTABLE_DIR)).unwrap();
        assert_eq!(portable_in(dir.path(), PORTABLE_DIR), Some(dir.path().join(PORTABLE_DIR)));
        // another app's folder doesn't count
        assert_eq!(portable_in(dir.path(), "Cogito-data"), None);
        // an app that's never portable: not even the folder it's in
        assert_eq!(portable_in(dir.path(), ""), None);
    }

    #[test]
    fn installed_keeps_the_default_webview_location() {
        let installed = DataDir { path: "/data".into(), portable: false };
        assert_eq!(installed.webview(), None);
        let portable = DataDir { path: "/stick/Discipline-data".into(), portable: true };
        assert_eq!(portable.webview(), Some(PathBuf::from("/stick/Discipline-data/webview")));
    }

    #[test]
    fn without_a_portable_folder_the_app_data_directory() {
        // (no folder of that name next to the test program)
        let resolved = resolve("Keel-test-no-such-data", Some("/data".into()));
        assert_eq!(resolved, Some(DataDir { path: "/data".into(), portable: false }));
        assert_eq!(resolve("Keel-test-no-such-data", None), None);
    }
}
