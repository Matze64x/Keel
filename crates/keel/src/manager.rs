//! For Keel's own desktop app: the installed apps on this PC and their sync state (`sync.json`),
//! changed only while the app is closed (see `desktop::lock`). Portable copies aren't found (their
//! data folder is wherever the copy is).

use std::path::{Path, PathBuf};

use std::net::{SocketAddr, UdpSocket};
use std::sync::{Arc, Mutex, mpsc};

use str0m::IceCreds;
use str0m::config::DtlsCert;

use crate::desktop::lock::{self, AppState, Locked};
use crate::sync::endpoint::{Command, Endpoint, EndpointConfig, EndpointEvent};
use crate::known::{APPS, KnownApp};
use crate::sync::state::Phone;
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

/// Adds a phone to a closed app (another PC's Keel gives that phone this PC's copy of the app):
/// it's accepted by its id and token, as if it had paired here.
pub fn link_phone(app: &'static KnownApp, dir: &Path, id: &str, name: &str, token_hash: &str, paired_at: u64) -> Result<(), ChangeError> {
    change(app, dir, |s| {
        if s.phone(id).is_some_and(|p| p.token_hash == token_hash) {
            return false;
        }
        s.pair_phone(Phone { id: id.into(), name: name.into(), token_hash: token_hash.into(), paired_at });
        true
    })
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

/// Keel answering phones in an app's place (on its port, with its key and its paired phones), while
/// the app is closed: a paired phone that connects reaches Keel, which gives it pairings
/// (keel/sync's `keel` message). Holds the app's lock until stopped (the app waits for it at start).
pub struct PhoneServer {
    commands: mpsc::Sender<Command>,
    thread: Option<std::thread::JoinHandle<()>>,
    _locked: Locked,
    /// Where phones reach it ("ip:port", the app's own)
    pub address: SocketAddr,
    /// The app's id, name and the fingerprint phones check (as in its QR code)
    pub device_id: String,
    pub name: String,
    pub fingerprint: String,
    pub ice_ufrag: String,
    pub ice_pass: String,
}

impl PhoneServer {
    pub fn send(&self, conn: u64, text: String) {
        let _ = self.commands.send(Command::Send { conn, text });
    }

    pub fn close(&self, conn: u64) {
        let _ = self.commands.send(Command::Close { conn });
    }
}

impl Drop for PhoneServer {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Starts answering phones in a closed app's place (see `PhoneServer`). Its events: connections,
/// messages, closings (never pairings: no pairing code is given out here).
pub fn serve_phones(app: &'static KnownApp, dir: &Path, events: Box<dyn Fn(EndpointEvent) + Send>) -> Result<PhoneServer, ChangeError> {
    let locked = lock::lock_closed(dir).map_err(|state| match state {
        AppState::Running => ChangeError::Running(app.name),
        _ => ChangeError::Unknown(app.name),
    })?;
    let state = read(app, dir).map_err(ChangeError::Failed)?.ok_or(ChangeError::NotSynced(app.name))?;
    let (Some(certificate), Some(private_key)) = (state.certificate_der(), state.private_key_der()) else {
        return Err(ChangeError::Failed(format!("{}'s key is damaged.", app.name)));
    };
    let ip = crate::sync::lan_ip().ok_or_else(|| ChangeError::Failed("This PC isn't on a local network.".into()))?;
    let socket = UdpSocket::bind(SocketAddr::new(ip, state.port)).map_err(|e| ChangeError::Failed(format!("Can't use {}'s port {}: {e}", app.name, state.port)))?;
    let address = socket.local_addr().map_err(|e| ChangeError::Failed(e.to_string()))?;
    let cert = DtlsCert { certificate, private_key };
    let server_fingerprint = crate::sync::fingerprint_hex(&cert);
    let (device_id, name, ice_ufrag, ice_pass) = (state.device_id.clone(), state.name.clone(), state.ice_ufrag.clone(), state.ice_pass.clone());
    let config = EndpointConfig {
        channel_label: app.config.sync.channel_label,
        cert,
        ice: IceCreds { ufrag: ice_ufrag.clone(), pass: ice_pass.clone() },
        device_id: device_id.clone(),
        state: Arc::new(Mutex::new(state)),
        // (nothing is saved while Keel answers: a phone's new name waits for the app itself; saving
        // this copy could write an old state over the app's file)
        save: Box::new(|_| Ok(())),
    };
    let endpoint = Endpoint::new(socket, config, events).map_err(|e| ChangeError::Failed(format!("Can't answer phones: {e}")))?;
    let (commands, receiver) = mpsc::channel();
    let thread = std::thread::Builder::new()
        .name("keel-phones".into())
        .spawn(move || endpoint.run(receiver))
        .map_err(|e| ChangeError::Failed(e.to_string()))?;
    Ok(PhoneServer { commands, thread: Some(thread), _locked: locked, address, device_id, name, fingerprint: server_fingerprint, ice_ufrag, ice_pass })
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

    #[test]
    fn answers_phones_in_a_closed_apps_place_and_holds_its_lock() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("matze64x.discipline");
        let provider = str0m::crypto::from_feature_flags();
        let cert = provider.dtls_provider.generate_certificate().unwrap();
        let mut state = state();
        state.certificate = crate::sync::state::hex(&cert.certificate);
        state.private_key = crate::sync::state::hex(&cert.private_key);
        // (any free port: the app's own would do as well)
        state.port = 0;
        state.save(&state_path(&dir)).unwrap();
        let app = &APPS[0];
        // never ran with the lock: not served
        assert!(matches!(serve_phones(app, &dir, Box::new(|_| {})), Err(ChangeError::Unknown("Discipline"))));
        drop(lock::hold(&dir));
        let server = serve_phones(app, &dir, Box::new(|_| {})).unwrap();
        // the phones' view of the key is the same as the PCs' (one fingerprint per app)
        assert_eq!(server.fingerprint, crate::sync::state::fingerprint(&cert.certificate));
        assert_eq!(server.device_id, "00000000000000aa");
        assert_ne!(server.address.port(), 0);
        // the app can't change meanwhile: it counts as running
        assert_eq!(lock::state(&dir), AppState::Running);
        drop(server);
        assert_eq!(lock::state(&dir), AppState::Closed);
        // a phone added for another PC's Keel
        link_phone(app, &dir, "0123456789abcdef", "iPhone", "hash", 5).unwrap();
        let s = read(app, &dir).unwrap().unwrap();
        assert_eq!(s.phone("0123456789abcdef").unwrap().token_hash, "hash");
    }
}
