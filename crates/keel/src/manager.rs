//! For Keel's own desktop app: the installed apps on this PC and their sync state (`sync.json`),
//! changed only while the app is closed (see `desktop::lock`). Portable copies aren't found (their
//! data folder is wherever the copy is).

use std::path::{Path, PathBuf};

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use str0m::IceCreds;
use str0m::config::DtlsCert;

use crate::desktop::lock::{self, AppState};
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
    change(app, dir, linking_phone(id, name, token_hash, paired_at))
}

/// `link_phone`'s change (also for `PhoneServer::change`)
pub fn linking_phone<'a>(id: &'a str, name: &'a str, token_hash: &'a str, paired_at: u64) -> impl FnOnce(&mut SyncState) -> bool + 'a {
    move |s| {
        if s.phone(id).is_some_and(|p| p.token_hash == token_hash) {
            return false;
        }
        s.pair_phone(Phone { id: id.into(), name: name.into(), token_hash: token_hash.into(), paired_at });
        true
    }
}

/// Changes a closed app's sync state: `change` returns whether it changed anything (then it's saved).
/// Holds the app's lock meanwhile, so the app can't start halfway (it waits for it).
pub fn change(app: &'static KnownApp, dir: &Path, change: impl FnOnce(&mut SyncState) -> bool) -> Result<(), ChangeError> {
    let _locked = lock_for_change(app, dir)?;
    apply(app, dir, change).map(|_| ())
}

/// Changes a closed app's `keel-settings.json` (see `desktop::settings`; an empty object if there's
/// none yet): `change` returns whether it changed anything (then it's saved). Under its lock, as
/// `change`.
pub fn change_settings(app: &'static KnownApp, dir: &Path, change: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>) -> bool) -> Result<(), ChangeError> {
    let _locked = lock_for_change(app, dir)?;
    apply_settings(dir, change)
}

/// Whether Keel's desktop app syncs for the app (`keelSyncs` in its keel-settings.json). Changed
/// also while the app runs (it never writes this field; it may write its own at the same moment,
/// which loses one of the two writes: rare, and the user sees the switch didn't take).
pub fn set_keel_syncs(app: &'static KnownApp, dir: &Path, on: bool) -> Result<(), ChangeError> {
    let change = |s: &mut serde_json::Map<String, serde_json::Value>| {
        let changed = s.get("keelSyncs").and_then(serde_json::Value::as_bool).unwrap_or(false) != on;
        s.insert("keelSyncs".into(), on.into());
        changed
    };
    match change_settings(app, dir, change) {
        Err(ChangeError::Running(_)) => apply_settings(dir, change),
        other => other,
    }
}

/// How this PC wants to be reached (`sync::net::Reach`, keel-settings.json's `reach`; None: removed),
/// written for every app on this PC; also while the app runs (it never writes this field; its
/// networking reads it in within seconds)
#[cfg(feature = "sync")]
pub fn set_reach(dir: &Path, reach: Option<&crate::sync::net::Reach>) -> Result<(), ChangeError> {
    let value = reach.and_then(|r| serde_json::to_value(r).ok());
    let change = |s: &mut serde_json::Map<String, serde_json::Value>| {
        let changed = s.get("reach") != value.as_ref();
        match &value {
            Some(v) => s.insert("reach".into(), v.clone()),
            None => s.remove("reach"),
        };
        changed
    };
    // (Keel's own field: written whether the app runs or not, without waiting for its lock)
    apply_settings(dir, change)
}

fn apply_settings(dir: &Path, change: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>) -> bool) -> Result<(), ChangeError> {
    let mut settings = crate::desktop::settings::read(dir).map_err(ChangeError::Failed)?.unwrap_or_default();
    if change(&mut settings) {
        crate::desktop::settings::write(dir, &settings).map_err(ChangeError::Failed)?;
    }
    Ok(())
}

/// Takes a closed app's lock for a change
fn lock_for_change(app: &'static KnownApp, dir: &Path) -> Result<lock::Locked, ChangeError> {
    // (listing the apps takes the lock for a moment too: a busy lock is retried briefly before it
    // counts as the app running)
    let mut tries = 0;
    loop {
        match lock::lock_closed(dir) {
            Ok(locked) => return Ok(locked),
            Err(AppState::Running) if tries < 10 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err(AppState::Running) => return Err(ChangeError::Running(app.name)),
            Err(_) => return Err(ChangeError::Unknown(app.name)),
        }
    }
}

/// Reads, changes and saves an app's sync state (the caller holds its lock). The state after it.
fn apply(app: &'static KnownApp, dir: &Path, change: impl FnOnce(&mut SyncState) -> bool) -> Result<SyncState, ChangeError> {
    // (read again under the lock: the app may have changed it since it was listed)
    let mut state = read(app, dir).map_err(ChangeError::Failed)?.ok_or(ChangeError::NotSynced(app.name))?;
    if change(&mut state) {
        state.save(&state_path(dir)).map_err(|e| ChangeError::Failed(format!("Can't save {}'s sync settings: {e}", app.name)))?;
    }
    Ok(state)
}

/// Keel answering phones in an app's place (on its port, with its key and its paired phones), while
/// the app is closed: a paired phone that connects reaches Keel, which gives it pairings
/// (keel/sync's `keel` message). Holds the app's lock until stopped (the app waits for it at start),
/// or until the app wants to start (`lock::wanted`): then it lets go at once, port first.
pub struct PhoneServer {
    app: &'static KnownApp,
    dir: PathBuf,
    commands: mpsc::Sender<Command>,
    stop: Arc<AtomicBool>,
    /// The app's lock while it's held (None once let go for the app); changes hold this meanwhile
    locked: Arc<Mutex<Option<lock::Locked>>>,
    /// The endpoint's copy of the app's state (phones it accepts)
    state: Arc<Mutex<SyncState>>,
    /// Holds the lock; stops the endpoint and lets go when told to or when the app wants to start
    watcher: Option<std::thread::JoinHandle<()>>,
    /// The app's connections to other PCs, in its place (None: not asked for, or it couldn't start)
    pcs: Arc<Mutex<Option<crate::sync::pcs::PcNet>>>,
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

    /// Whether it still answers (false once it let go for the app)
    pub fn serving(&self) -> bool {
        self.locked.lock().unwrap().is_some()
    }

    /// Changes the app's sync state while answering in its place (as `change` does for a closed
    /// app: this holds its lock); the endpoint accepts from then on what it says (e.g. a phone
    /// another PC's Keel gave this PC).
    pub fn change(&self, change: impl FnOnce(&mut SyncState) -> bool) -> Result<(), ChangeError> {
        let locked = self.locked.lock().unwrap();
        if locked.is_none() {
            return Err(ChangeError::Running(self.app.name));
        }
        let mut state = apply(self.app, &self.dir, change)?;
        let mut current = self.state.lock().unwrap();
        // (read in from keel-settings.json, not sync.json: kept)
        state.reach = current.reach.take();
        *current = state;
        Ok(())
    }

    /// Reads the endpoint's copy of the app's state (what it learned since, unsaved, included)
    pub fn read<T>(&self, read: impl FnOnce(&SyncState) -> T) -> T {
        read(&self.state.lock().unwrap())
    }

    /// How this PC wants to be reached, told to the phones from now on (`sync::net::Reach`)
    pub fn set_reach(&self, reach: Option<crate::sync::net::Reach>) {
        self.state.lock().unwrap().reach = reach;
    }

    /// Changes the app's `keel-settings.json` while answering in its place (as `change_settings`)
    pub fn change_settings(&self, change: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>) -> bool) -> Result<(), ChangeError> {
        let locked = self.locked.lock().unwrap();
        if locked.is_none() {
            return Err(ChangeError::Running(self.app.name));
        }
        apply_settings(&self.dir, change)
    }

    /// The app's data files (`desktop::store`), while answering in its place: only a store the app
    /// made (else the app hasn't run with a version that has one). Each holds the lock meanwhile, so
    /// letting go for the app waits for a write in progress.
    pub fn workspace_open(&self) -> Result<crate::desktop::store::Opened, String> {
        self.with_store(crate::desktop::store::open)
    }

    pub fn workspace_read(&self, keys: &[String], prefixes: &[String]) -> Result<crate::desktop::store::Read, String> {
        self.with_store(|dir| crate::desktop::store::read(dir, keys, prefixes))
    }

    pub fn workspace_commit(&self, check: &crate::desktop::store::Check, ops: &[crate::desktop::store::Op]) -> Result<(), String> {
        self.with_store(|dir| crate::desktop::store::commit(dir, check, ops))
    }

    fn with_store<T>(&self, f: impl FnOnce(&Path) -> Result<T, String>) -> Result<T, String> {
        let locked = self.locked.lock().unwrap();
        if locked.is_none() {
            return Err(ChangeError::Running(self.app.name).to_string());
        }
        if !crate::desktop::store::exists(&self.dir) {
            return Err(format!("Update {} on this PC and open it once: its version keeps its data where Keel can't sync it.", self.app.name));
        }
        f(&self.dir)
    }

    /// Sends to another PC connected for the app (`pc_events`' connections)
    pub fn pc_send(&self, conn: u64, text: String) {
        if let Some(pcs) = self.pcs.lock().unwrap().as_ref() {
            pcs.send(conn, text);
        }
    }

    pub fn pc_close(&self, conn: u64) {
        if let Some(pcs) = self.pcs.lock().unwrap().as_ref() {
            pcs.close(conn);
        }
    }

    /// Where other PCs reach the app here (None: not serving them)
    pub fn pc_address(&self) -> Option<SocketAddr> {
        self.pcs.lock().unwrap().as_ref().map(|p| p.local_addr())
    }

    /// Closes a phone's connections (it was removed: `change` first)
    pub fn forget_phone(&self, phone_id: &str) {
        let _ = self.commands.send(Command::Forget { phone_id: phone_id.into() });
    }
}

impl Drop for PhoneServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(pcs) = self.pcs.lock().unwrap().take() {
            pcs.stop();
        }
        let _ = self.commands.send(Command::Stop);
        if let Some(watcher) = self.watcher.take() {
            let _ = watcher.join();
        }
    }
}

/// Starts answering phones in a closed app's place (see `PhoneServer`). Its events: connections,
/// messages, closings (never pairings: no pairing code is given out here). With `pc_events`, also
/// the app's other PCs: it listens on the app's TCP port, announces the app with mDNS and dials
/// its paired PCs, with the app's key (its events: connections and messages; pairing and asking
/// are left to the app itself).
/// `released` is called once if it stops by itself: the app starts (or its endpoint ended), not when
/// it's dropped.
pub fn serve_phones(
    app: &'static KnownApp,
    dir: &Path,
    events: Box<dyn Fn(EndpointEvent) + Send>,
    pc_events: Option<crate::sync::pcs::Events>,
    released: Box<dyn FnOnce() + Send>,
) -> Result<PhoneServer, ChangeError> {
    let locked = lock::lock_closed(dir).map_err(|state| match state {
        AppState::Running => ChangeError::Running(app.name),
        _ => ChangeError::Unknown(app.name),
    })?;
    // (the app is starting right now: it gets its lock and port)
    if lock::wanted(dir) {
        return Err(ChangeError::Running(app.name));
    }
    // (an older version wouldn't ask for its port back)
    if !locked.steps_aside() {
        return Err(ChangeError::Failed(format!("Update {} on this PC (and open it once) to let phones connect to Keel for it.", app.name)));
    }
    let state = read(app, dir).map_err(ChangeError::Failed)?.ok_or(ChangeError::NotSynced(app.name))?;
    let (Some(certificate), Some(private_key)) = (state.certificate_der(), state.private_key_der()) else {
        return Err(ChangeError::Failed(format!("{}'s key is damaged.", app.name)));
    };
    let ips = crate::sync::net::local_addresses();
    if ips.is_empty() {
        return Err(ChangeError::Failed("This PC isn't connected to a network.".into()));
    }
    // (exactly the app's port: its phones know that one)
    let sockets = crate::sync::net::bind_udp(&ips, state.port, 1).ok_or_else(|| ChangeError::Failed(format!("Can't use {}'s port {}.", app.name, state.port)))?;
    let address = sockets[0].local_addr().map_err(|e| ChangeError::Failed(e.to_string()))?;
    let pc_keys = (certificate.clone(), private_key.clone());
    let cert = DtlsCert { certificate, private_key };
    let server_fingerprint = crate::sync::fingerprint_hex(&cert);
    let (device_id, name, ice_ufrag, ice_pass) = (state.device_id.clone(), state.name.clone(), state.ice_ufrag.clone(), state.ice_pass.clone());
    // (told to the phones as the app would: how this PC wants to be reached)
    let mut state = state;
    state.reach = crate::sync::net::Reach::read(dir);
    let shared = Arc::new(Mutex::new(state));
    let config = EndpointConfig {
        channel_label: app.config.sync.channel_label,
        cert,
        ice: IceCreds { ufrag: ice_ufrag.clone(), pass: ice_pass.clone() },
        device_id: device_id.clone(),
        state: shared.clone(),
        // (nothing is saved while Keel answers: a phone's new name waits for the app itself; saving
        // this copy could write an old state over the app's file)
        save: Box::new(|_| Ok(())),
        // (a phone asking to sync asks the app itself: nobody here would answer)
        answers_asks: Arc::new(AtomicBool::new(false)),
    };
    let (commands, receiver) = mpsc::channel();
    let endpoint = Endpoint::new(sockets, config, events).map_err(|e| ChangeError::Failed(format!("Can't answer phones: {e}")))?;
    let thread = std::thread::Builder::new()
        .name("keel-phones".into())
        .spawn(move || endpoint.run(receiver))
        .map_err(|e| ChangeError::Failed(e.to_string()))?;
    let stop = Arc::new(AtomicBool::new(false));
    let locked = Arc::new(Mutex::new(Some(locked)));
    let pcs = Arc::new(Mutex::new(pc_events.and_then(|events| {
        // (what it learns, e.g. a PC's new address, is saved while Keel holds the app's lock)
        let (save_locked, save_dir) = (locked.clone(), dir.to_path_buf());
        let config = crate::sync::pcs::PcNetConfig {
            names: app.config.sync,
            certificate: pc_keys.0,
            private_key: pc_keys.1,
            state: shared.clone(),
            // (try_lock: PcNet saves while holding the state, and `change` takes the lock before the
            // state: waiting here could deadlock; busy means a change or letting go is under way)
            save: Arc::new(move |s: &SyncState| match save_locked.try_lock() {
                Ok(guard) if guard.is_some() => s.save(&state_path(&save_dir)),
                Ok(_) => Err(std::io::Error::other("the app has its sync state back")),
                Err(_) => Err(std::io::Error::other("busy: saved with the next change")),
            }),
            discovery: true,
            // (a PC asking to sync asks the app itself: nobody here would answer)
            answers_asks: Arc::new(AtomicBool::new(false)),
            addresses: crate::sync::net::local_addresses,
        };
        match crate::sync::pcs::PcNet::start(tauri::async_runtime::handle().inner(), std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED), config, events) {
            Ok(pcs) => Some(pcs),
            Err(e) => {
                log::warn!("can't serve {}'s other PCs: {e}", app.name);
                None
            }
        }
    })));
    let (watch_stop, watch_commands, watch_dir, watch_locked, watch_pcs) = (stop.clone(), commands.clone(), dir.to_path_buf(), locked.clone(), pcs.clone());
    let watcher = std::thread::Builder::new()
        .name("keel-phones-lock".into())
        .spawn(move || {
            let mut wanted = false;
            while !watch_stop.load(Ordering::Relaxed) {
                if thread.is_finished() {
                    wanted = true;
                    break;
                }
                if lock::wanted(&watch_dir) {
                    wanted = true;
                    let _ = watch_commands.send(Command::Stop);
                    break;
                }
                // (an app that starts waits for its lock this much longer at most)
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            // the port first, then the lock: the app binds its port once it holds the lock (a change
            // in progress finishes first)
            let _ = thread.join();
            if let Some(pcs) = watch_pcs.lock().unwrap().take() {
                pcs.stop();
            }
            drop(watch_locked.lock().unwrap().take());
            if wanted && !watch_stop.load(Ordering::Relaxed) {
                released();
            }
        })
        .map_err(|e| ChangeError::Failed(e.to_string()))?;
    Ok(PhoneServer { app, dir: dir.to_path_buf(), commands, stop, locked, state: shared, watcher: Some(watcher), pcs, address, device_id, name, fingerprint: server_fingerprint, ice_ufrag, ice_pass })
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
        assert!(matches!(serve_phones(app, &dir, Box::new(|_| {}), None, Box::new(|| {})), Err(ChangeError::Unknown("Discipline"))));
        // an older version (its lock never marked): not served, it wouldn't ask for its port back
        std::fs::write(dir.join(lock::LOCK_FILE), b"").unwrap();
        assert!(matches!(serve_phones(app, &dir, Box::new(|_| {}), None, Box::new(|| {})), Err(ChangeError::Failed(m)) if m.starts_with("Update Discipline")));
        drop(lock::hold(&dir));
        let server = serve_phones(app, &dir, Box::new(|_| {}), None, Box::new(|| panic!("released when dropped"))).unwrap();
        // the phones' view of the key is the same as the PCs' (one fingerprint per app)
        assert_eq!(server.fingerprint, crate::sync::state::fingerprint(&cert.certificate));
        assert_eq!(server.device_id, "00000000000000aa");
        assert_ne!(server.address.port(), 0);
        // the app can't change meanwhile: it counts as running
        assert_eq!(lock::state(&dir), AppState::Running);
        assert!(server.serving());
        // changed while answering: saved, and the endpoint accepts the new phone
        server.change(linking_phone("1111111111111111", "Pixel", "hash2", 6)).unwrap();
        assert_eq!(read(app, &dir).unwrap().unwrap().phone("1111111111111111").unwrap().token_hash, "hash2");
        assert!(server.state.lock().unwrap().phone("1111111111111111").is_some());
        drop(server);
        assert_eq!(lock::state(&dir), AppState::Closed);
        // the app starting makes it let go at once: the app gets its lock (and its port) in time
        let (tx, rx) = mpsc::channel();
        let server = serve_phones(app, &dir, Box::new(|_| {}), None, Box::new(move || tx.send(()).unwrap())).unwrap();
        let port = server.address;
        let started = std::time::Instant::now();
        let held = lock::hold(&dir).expect("the app got its lock");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        assert!(!server.serving());
        assert!(matches!(server.change(|_| true), Err(ChangeError::Running("Discipline"))));
        assert!(std::net::UdpSocket::bind(port).is_ok(), "the port is free again");
        // (and Keel doesn't answer again while the app starts or runs)
        assert!(matches!(serve_phones(app, &dir, Box::new(|_| {}), None, Box::new(|| {})), Err(ChangeError::Running("Discipline"))));
        drop(server);
        drop(held);
        // Keel's settings of a closed app
        change_settings(app, &dir, |s| {
            s.insert("updates".into(), "ask".into());
            true
        })
        .unwrap();
        assert_eq!(crate::desktop::settings::read(&dir).unwrap().unwrap()["updates"], "ask");
        // a phone added for another PC's Keel
        link_phone(app, &dir, "0123456789abcdef", "iPhone", "hash", 5).unwrap();
        let s = read(app, &dir).unwrap().unwrap();
        assert_eq!(s.phone("0123456789abcdef").unwrap().token_hash, "hash");
    }
}
