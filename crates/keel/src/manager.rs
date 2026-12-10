//! For Keel's own desktop app: the installed apps on this PC and their sync state (`sync.json`),
//! changed only while the app is closed (see `desktop::lock`). Portable copies aren't found (their
//! data folder is wherever the copy is).

use std::path::{Path, PathBuf};

use crate::desktop::lock::{self, AppState};
use crate::known::{APPS, KnownApp};
use crate::sync::state::{SyncState, state_path};

/// An app installed on this PC (its data folder exists)
pub struct InstalledApp {
    pub app: &'static KnownApp,
    pub dir: PathBuf,
    pub state: AppState,
    /// Its `sync.json` (None: it never synced yet; Err: it can't be read)
    pub sync: Result<Option<SyncState>, String>,
}

/// The apps installed for this user: `data_root` is the system's data folder (Tauri's
/// `path().data_dir()`: `~/.local/share`, `%APPDATA%`), each app's folder its identifier in it.
pub fn installed(data_root: &Path) -> Vec<InstalledApp> {
    APPS.iter()
        .filter_map(|app| {
            let dir = data_root.join(app.identifier);
            dir.is_dir().then(|| InstalledApp { app, state: lock::state(&dir), sync: read(app, &dir), dir })
        })
        .collect()
}

fn read(app: &KnownApp, dir: &Path) -> Result<Option<SyncState>, String> {
    match std::fs::read_to_string(state_path(dir)) {
        Ok(text) => SyncState::parse(&text, app.config.sync.default_port).map(Some).map_err(|e| format!("{}'s sync settings are damaged: {e}", app.name)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Can't read {}'s sync settings: {e}", app.name)),
    }
}

/// Why an app's sync state wasn't changed (the message for the user)
#[derive(Debug, PartialEq, Eq)]
pub enum ChangeError {
    Running(&'static str),
    Unknown(&'static str),
    NotSynced(&'static str),
    Failed(String),
}

impl std::fmt::Display for ChangeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ChangeError::Running(name) => write!(f, "{name} is open. Close it to change its devices here."),
            ChangeError::Unknown(name) => write!(f, "Update {name} and open it once, then close it to change its devices here."),
            ChangeError::NotSynced(name) => write!(f, "{name} hasn't synced yet: it has no devices."),
            ChangeError::Failed(message) => f.write_str(message),
        }
    }
}

/// Changes a closed app's sync state: `change` returns whether it changed anything (then it's saved).
/// Holds the app's lock meanwhile, so the app can't start halfway (it waits for it).
pub fn change(app: &'static KnownApp, dir: &Path, change: impl FnOnce(&mut SyncState) -> bool) -> Result<(), ChangeError> {
    // (listing the apps takes the lock for a moment too: a busy lock is retried briefly before it
    // counts as the app running)
    let mut tries = 0;
    let _locked = loop {
        match lock::lock_closed(dir) {
            Ok(locked) => break locked,
            Err(AppState::Running) if tries < 10 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err(AppState::Running) => return Err(ChangeError::Running(app.name)),
            Err(_) => return Err(ChangeError::Unknown(app.name)),
        }
    };
    // (read again under the lock: the app may have changed it since it was listed)
    let mut state = read(app, dir).map_err(ChangeError::Failed)?.ok_or(ChangeError::NotSynced(app.name))?;
    if change(&mut state) {
        state.save(&state_path(dir)).map_err(|e| ChangeError::Failed(format!("Can't save {}'s sync settings: {e}", app.name)))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> SyncState {
        let text = r#"{"deviceId":"00000000000000aa","name":"Desk","certificate":"00","privateKey":"00","iceUfrag":"u","icePass":"p","port":47680,"tcpPort":47680,"phones":[{"id":"ph","name":"iPhone","tokenHash":"h","pairedAt":1}],"pcs":[{"id":"pc","name":"Laptop","fingerprint":"f","pairedAt":2}]}"#;
        SyncState::parse(text, 47680).unwrap()
    }

    #[test]
    fn finds_the_installed_apps_and_changes_a_closed_one() {
        let root = tempfile::tempdir().unwrap();
        let discipline = root.path().join("matze64x.discipline");
        std::fs::create_dir_all(root.path().join("matze64x.cogito")).unwrap();
        let mut first = state();
        first.other.insert("future".into(), serde_json::json!({ "kept": true }));
        first.save(&state_path(&discipline)).unwrap();

        let apps = installed(root.path());
        assert_eq!(apps.iter().map(|a| a.app.name).collect::<Vec<_>>(), ["Discipline", "Cogito"]);
        assert_eq!(apps[0].sync.as_ref().unwrap().as_ref().unwrap().phones[0].name, "iPhone");
        assert!(apps[1].sync.as_ref().unwrap().is_none());
        // never ran with the lock: whether it runs can't be told
        assert_eq!(apps[0].state, AppState::Unknown);
        let app = apps[0].app;
        assert_eq!(change(app, &discipline, |s| s.forget_phone("ph")), Err(ChangeError::Unknown("Discipline")));

        // running
        let held = lock::hold(&discipline).unwrap();
        assert_eq!(installed(root.path())[0].state, AppState::Running);
        assert_eq!(change(app, &discipline, |s| s.forget_phone("ph")), Err(ChangeError::Running("Discipline")));
        drop(held);

        // closed: changed and saved
        assert_eq!(installed(root.path())[0].state, AppState::Closed);
        change(app, &discipline, |s| s.forget_phone("ph") | s.forget_pc("pc")).unwrap();
        let saved = installed(root.path());
        let s = saved[0].sync.as_ref().unwrap().as_ref().unwrap();
        assert!(s.phones.is_empty() && s.pcs.is_empty());
        assert_eq!(s.device_id, "00000000000000aa");
        // a field this version doesn't know (a newer app's) stays
        assert_eq!(s.other.get("future"), Some(&serde_json::json!({ "kept": true })));

        // an app that never synced has nothing to change
        let cogito = root.path().join("matze64x.cogito");
        drop(lock::hold(&cogito));
        assert_eq!(change(saved[1].app, &cogito, |_| true), Err(ChangeError::NotSynced("Cogito")));
    }
}
