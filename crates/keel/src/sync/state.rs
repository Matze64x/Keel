//! What the desktop app keeps for syncing, in `sync.json` in its data folder: its identity (device
//! id, name, the key phones pin, fixed ICE credentials and port, so a phone's stored pairing stays
//! valid across restarts), the paired phones (their tokens only as SHA-256 hashes) and the paired
//! PCs (their certificates' fingerprints).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::net::Addresses;
use crate::desktop::write_private;

/// The file in the app's data folder
pub const STATE_FILE: &str = "sync.json";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Phone {
    pub id: String,
    pub name: String,
    /// SHA-256 of the phone's token, hex
    pub token_hash: String,
    /// Unix seconds
    pub paired_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairedPc {
    pub id: String,
    pub name: String,
    /// SHA-256 of its certificate (DER), hex: only that certificate is accepted from it
    pub fingerprint: String,
    /// Unix seconds
    pub paired_at: u64,
    /// Where it can be reached (its home and Tailscale addresses, as it told them or was reached
    /// there). Replaced `lastAddress` (one "ip:port") on 2026-12-13: see `SyncState::parse`.
    #[serde(default, skip_serializing_if = "is_empty")]
    pub addresses: Addresses,
    /// An address it has that wasn't kept, as all its addresses are pinned (the user removes one)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_address: Option<String>,
    /// The most recently used address, written only for older versions, which read nothing else
    /// (`save` fills it; on loading it becomes part of `addresses`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_address: Option<String>,
    /// When it refused to sync with this PC (Unix seconds): not asked again until the user says so.
    /// Added 2026-12-11 (asking a PC that doesn't know this one yet).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused_at: Option<u64>,
    /// The `at` of the last `Reach` it told that was applied here (since 2026-12-15)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reach_at: Option<u64>,
}

fn is_empty(addresses: &Addresses) -> bool {
    addresses.0.is_empty()
}

impl PairedPc {
    pub fn new(id: String, name: String, fingerprint: String, paired_at: u64) -> Self {
        PairedPc { id, name, fingerprint, paired_at, addresses: Addresses::default(), waiting_address: None, last_address: None, refused_at: None, reach_at: None }
    }

    /// How it wants to be reached, if newer than the one applied last (`keep`: the address it's
    /// connected over, never forgotten); whether anything changed
    pub fn apply_reach(&mut self, reach: &super::net::Reach, port: u16, now: u64, keep: Option<std::net::SocketAddr>) -> bool {
        if self.reach_at.is_some_and(|at| at >= reach.at) {
            return false;
        }
        self.addresses.apply_reach(reach, port, now, keep);
        self.reach_at = Some(reach.at);
        true
    }

    /// Learns an address it has (see `Addresses::learn`); true if anything changed
    pub fn learn(&mut self, address: std::net::SocketAddr, now: u64, used: bool) -> bool {
        use super::net::Learned;
        let before = self.addresses.clone();
        let learned = if used { self.addresses.used(address, now) } else { self.addresses.learn(address, now) };
        let waiting = match learned {
            Learned::Full => Some(address.to_string()),
            Learned::Ignored | Learned::Known => self.waiting_address.clone(),
            Learned::Added | Learned::Replaced(_) => self.waiting_address.clone().filter(|w| *w != address.to_string()),
        };
        let changed = before != self.addresses || waiting != self.waiting_address;
        self.waiting_address = waiting;
        changed
    }

    /// The address waiting for room takes a place, if there is one now (after the user removed or
    /// unpinned one)
    pub fn make_room(&mut self, now: u64) {
        if let Some(waiting) = self.waiting_address.clone().and_then(|w| w.parse().ok()) {
            self.learn(waiting, now, false);
        }
    }
}

/// A device the user blocked: its requests are refused without asking
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlockedDevice {
    pub id: String,
    pub name: String,
    /// "phone" or "pc"
    pub kind: String,
    /// A PC's certificate fingerprint (a phone has no fixed key)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// Unix seconds
    pub blocked_at: u64,
}

/// keel/workspace's `Dataset` as mirrored in `sync.json`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetMirror {
    pub id: String,
    pub name: String,
    /// ms since 1970 (0: never renamed)
    pub renamed_at: u64,
}

/// The most profiles a mirror keeps (more are left out)
pub const MAX_PROFILES: usize = 100;

/// A list of profiles as it comes from a page or another PC's Keel: the valid ones, each id once
pub fn checked_profiles(profiles: Vec<DatasetMirror>) -> Vec<DatasetMirror> {
    let mut out: Vec<DatasetMirror> = Vec::new();
    for p in profiles.into_iter().filter_map(DatasetMirror::checked) {
        if out.len() < MAX_PROFILES && !out.iter().any(|q| q.id == p.id) {
            out.push(p);
        }
    }
    out
}

impl DatasetMirror {
    /// Checked as it comes from a page or another PC's Keel (None: not valid)
    pub fn checked(self) -> Option<Self> {
        let name: String = self.name.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string();
        let id_ok = !self.id.is_empty() && self.id.len() <= 64 && self.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        (id_ok && !name.is_empty()).then_some(DatasetMirror { name, ..self })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    pub device_id: String,
    pub name: String,
    /// DTLS certificate and its private key, DER as hex
    pub certificate: String,
    pub private_key: String,
    pub ice_ufrag: String,
    pub ice_pass: String,
    /// UDP port for phones
    pub port: u16,
    /// TCP port for other PCs (a file from before PCs synced has none: see `parse`)
    pub tcp_port: u16,
    #[serde(default)]
    pub phones: Vec<Phone>,
    #[serde(default)]
    pub pcs: Vec<PairedPc>,
    /// The app's data set (keel/workspace's `Dataset`), mirrored here by the app so Keel's desktop
    /// app can show it while the app is closed; Keel writes a newer name here, which the app takes
    /// at its next start. Added 2026-12-11 (missing before).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dataset: Option<DatasetMirror>,
    /// Every profile's data set (keel/workspace's profiles, in their order; empty: the app has no
    /// profile now), mirrored by the app so Keel's desktop app shows them all. Added 2026-12-15
    /// (missing: an older version, not known).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profiles: Option<Vec<DatasetMirror>>,
    /// PCs and phones the user removed (their ids): one that asks to sync again is refused without
    /// asking the user; pairing again takes it off. Added 2026-12-11.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed: Vec<String>,
    /// Devices the user blocked (added 2026-12-13)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocked: Vec<BlockedDevice>,
    /// Requests to sync from devices that aren't paired are refused without asking (the user's
    /// setting; added 2026-12-13)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refuse_requests: bool,
    /// Whether sync is on when the app starts: "on", "off" or "last" (as it was last); None: "off"
    /// (as before 2026-12-13, when it was always off at a start)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup: Option<String>,
    /// Sync was on when it was last switched, by the user or by Keel's desktop app (for `startup` "last")
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub last_enabled: bool,
    /// How this PC wants to be reached (`Reach`, set in Keel's desktop app: keel-settings.json's
    /// `reach`, read in by the networking); told to every device that connects. Not in sync.json.
    #[serde(skip)]
    pub reach: Option<super::net::Reach>,
    /// Fields a newer version wrote: kept as they are when this version saves (Keel's desktop app
    /// changes every app's file, whatever Keel version the app is on)
    #[serde(flatten)]
    pub other: serde_json::Map<String, serde_json::Value>,
}

pub fn random_text(len: usize) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut bytes = vec![0u8; len];
    getrandom::fill(&mut bytes).expect("the system's random number generator");
    // (256 % 62 leaves a tiny bias; irrelevant for these lengths)
    bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("the system's random number generator");
    hex(&buf)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok()).collect()
}

pub fn sha256_hex(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

/// A certificate's fingerprint: SHA-256 of its DER, hex (as phones and other PCs pin it)
pub fn fingerprint(der: &[u8]) -> String {
    hex(&Sha256::digest(der))
}

/// Compares without stopping at the first difference (no timing hint about how much matched).
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The computer's name, as the system shows it: Windows' COMPUTERNAME, the Mac's computer name
/// (`scutil`), Linux's host name. "PC" if none is found.
fn default_name() -> String {
    let name = computer_name().unwrap_or_default().trim().to_string();
    if name.is_empty() { "PC".into() } else { name }
}

#[cfg(windows)]
fn computer_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

#[cfg(target_os = "macos")]
fn computer_name() -> Option<String> {
    let output = std::process::Command::new("scutil").args(["--get", "ComputerName"]).output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn computer_name() -> Option<String> {
    std::fs::read_to_string("/proc/sys/kernel/hostname").or_else(|_| std::fs::read_to_string("/etc/hostname")).ok().or_else(|| std::env::var("HOSTNAME").ok())
}

impl SyncState {
    /// A new identity; `port`: the app's default port (`Config::default_port`), for UDP and TCP.
    fn create(certificate: &[u8], private_key: &[u8], port: u16) -> Self {
        SyncState {
            device_id: random_hex(8),
            name: default_name(),
            certificate: hex(certificate),
            private_key: hex(private_key),
            ice_ufrag: random_text(8),
            ice_pass: random_text(24),
            port,
            tcp_port: port,
            phones: Vec::new(),
            pcs: Vec::new(),
            dataset: None,
            profiles: None,
            removed: Vec::new(),
            blocked: Vec::new(),
            refuse_requests: false,
            startup: None,
            last_enabled: false,
            reach: None,
            other: serde_json::Map::new(),
        }
    }

    /// Reads `sync.json`. A file from before PCs synced has no `tcpPort` (and no `pcs`): it gets
    /// `default_port`, the app's (`Config::default_port`), as it did when the port was a constant.
    /// A paired PC's `lastAddress` (before 2026-12-13) becomes the first of its `addresses`.
    pub fn parse(text: &str, default_port: u16) -> serde_json::Result<Self> {
        let mut value: serde_json::Value = serde_json::from_str(text)?;
        if let Some(fields) = value.as_object_mut() {
            fields.entry("tcpPort").or_insert(default_port.into());
            if let Some(pcs) = fields.get_mut("pcs").and_then(serde_json::Value::as_array_mut) {
                for pc in pcs.iter_mut().filter_map(serde_json::Value::as_object_mut) {
                    if let Some(last) = pc.remove("lastAddress")
                        && let Some(address) = last.as_str().and_then(|a| a.parse::<std::net::SocketAddr>().ok())
                        && !pc.contains_key("addresses")
                    {
                        let mut addresses = Addresses::default();
                        addresses.learn(address, 0);
                        pc.insert("addresses".into(), serde_json::to_value(addresses)?);
                    }
                }
            }
        }
        serde_json::from_value(value)
    }

    /// Loads the state, or creates (and saves) a new identity. `generate` makes a certificate and
    /// key (DER); `default_port` is the app's (`Config::default_port`).
    pub fn load_or_create(path: &Path, default_port: u16, generate: impl FnOnce() -> (Vec<u8>, Vec<u8>)) -> std::io::Result<Self> {
        match std::fs::read_to_string(path) {
            Ok(text) => {
                let state = SyncState::parse(&text, default_port).map_err(|e| std::io::Error::other(format!("{} is damaged: {e}", path.display())))?;
                if state.certificate_der().is_none() || state.private_key_der().is_none() {
                    return Err(std::io::Error::other(format!("{} has a damaged key", path.display())));
                }
                Ok(state)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let (certificate, key) = generate();
                let state = SyncState::create(&certificate, &key, default_port);
                state.save(path)?;
                Ok(state)
            }
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        // (for an app on an older version, whose file Keel's desktop app may write)
        let mut written = self.clone();
        for pc in &mut written.pcs {
            pc.last_address = pc.addresses.0.iter().max_by_key(|a| (a.last_used, a.last_seen)).map(|a| a.address.clone());
        }
        let text = serde_json::to_string_pretty(&written).map_err(std::io::Error::other)?;
        // it holds the key: only for this user
        write_private(path, &text)
    }

    pub fn certificate_der(&self) -> Option<Vec<u8>> {
        unhex(&self.certificate)
    }

    pub fn private_key_der(&self) -> Option<Vec<u8>> {
        unhex(&self.private_key)
    }

    pub fn phone(&self, id: &str) -> Option<&Phone> {
        self.phones.iter().find(|p| p.id == id)
    }

    /// Adds or replaces a paired phone.
    pub fn pair_phone(&mut self, phone: Phone) {
        self.removed.retain(|r| *r != phone.id);
        self.blocked.retain(|b| b.id != phone.id);
        self.phones.retain(|p| p.id != phone.id);
        self.phones.push(phone);
    }

    pub fn forget_phone(&mut self, id: &str) -> bool {
        let before = self.phones.len();
        self.phones.retain(|p| p.id != id);
        let forgot = self.phones.len() != before;
        if forgot {
            self.remember_removed(id);
        }
        forgot
    }

    /// Whether the user removed this PC or phone (it's refused without asking)
    pub fn was_removed(&self, id: &str) -> bool {
        self.removed.iter().any(|r| r == id)
    }

    fn remember_removed(&mut self, id: &str) {
        const KEPT: usize = 64;
        self.removed.retain(|r| r != id);
        self.removed.push(id.to_string());
        if self.removed.len() > KEPT {
            self.removed.remove(0);
        }
    }

    /// Whether the user blocked this device (a PC: its id or its key)
    pub fn is_blocked(&self, id: &str, fingerprint: Option<&str>) -> bool {
        self.blocked.iter().any(|b| b.id == id || (fingerprint.is_some() && b.fingerprint.as_deref() == fingerprint))
    }

    /// Blocks a device (kept until the user unblocks it, at most 256: the oldest goes)
    pub fn block(&mut self, device: BlockedDevice) {
        const KEPT: usize = 256;
        self.blocked.retain(|b| b.id != device.id);
        self.blocked.push(device);
        if self.blocked.len() > KEPT {
            self.blocked.remove(0);
        }
    }

    pub fn unblock(&mut self, id: &str) -> bool {
        let before = self.blocked.len();
        self.blocked.retain(|b| b.id != id);
        self.blocked.len() != before
    }

    pub fn pc_mut(&mut self, id: &str) -> Option<&mut PairedPc> {
        self.pcs.iter_mut().find(|p| p.id == id)
    }

    pub fn pc(&self, id: &str) -> Option<&PairedPc> {
        self.pcs.iter().find(|p| p.id == id)
    }

    /// Adds or replaces a paired PC.
    pub fn pair_pc(&mut self, pc: PairedPc) {
        self.removed.retain(|r| *r != pc.id);
        self.blocked.retain(|b| b.id != pc.id && b.fingerprint.as_deref() != Some(&pc.fingerprint));
        self.pcs.retain(|p| p.id != pc.id);
        self.pcs.push(pc);
    }

    pub fn forget_pc(&mut self, id: &str) -> bool {
        let before = self.pcs.len();
        self.pcs.retain(|p| p.id != id);
        let forgot = self.pcs.len() != before;
        if forgot {
            self.remember_removed(id);
        }
        forgot
    }
}

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pcs_reach_is_applied_once_per_change_and_kept_in_sync_json_but_never_its_own() {
        use super::super::net::{Reach, ReachAddress};
        let mut pc = PairedPc::new("0000000000000011".into(), "Laptop".into(), "ab".repeat(32), 1);
        let reach = Reach { at: 5, addresses: vec![ReachAddress { ip: "100.64.0.9".into(), pinned: true }], removed: vec![] };
        assert!(pc.apply_reach(&reach, 47680, 1, None));
        assert_eq!(pc.reach_at, Some(5));
        // (changed on the device meanwhile, e.g. by the user: an old reach doesn't undo it)
        pc.addresses.set("100.64.0.9:47680", None, false);
        assert!(!pc.apply_reach(&reach, 47680, 2, None));
        assert!(!pc.addresses.0[0].pinned);
        assert!(pc.apply_reach(&Reach { at: 6, ..reach }, 47680, 3, None));
        assert!(pc.addresses.0[0].pinned);
        // reachAt is stored; this PC's own reach (read from keel-settings.json) never is
        let dir = tempfile::tempdir().unwrap();
        let path = state_path(dir.path());
        let mut state = SyncState::load_or_create(&path, 47680, || (vec![1, 2, 3], vec![4, 5])).unwrap();
        state.pcs.push(pc);
        state.reach = Some(Reach::default());
        state.save(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"reachAt\": 6"), "{text}");
        assert!(!text.contains("\"reach\""), "{text}");
        assert_eq!(SyncState::load_or_create(&path, 47680, || panic!()).unwrap().pcs[0].reach_at, Some(6));
    }

    #[test]
    fn creates_once_then_loads_the_same_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = state_path(dir.path());
        let first = SyncState::load_or_create(&path, 47680, || (vec![1, 2, 3], vec![4, 5])).unwrap();
        let second = SyncState::load_or_create(&path, 47680, || panic!("must not generate again")).unwrap();
        assert_eq!(first.device_id, second.device_id);
        assert_eq!(second.certificate_der(), Some(vec![1, 2, 3]));
        assert_eq!(first.device_id.len(), 16);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn a_damaged_file_is_an_error_not_a_new_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = state_path(dir.path());
        std::fs::write(&path, "{ not json").unwrap();
        assert!(SyncState::load_or_create(&path, 47680, || panic!("must not replace a damaged file")).is_err());
    }

    #[test]
    fn the_data_set_mirror_is_optional_and_checked() {
        let mut state = SyncState::create(&[1], &[2], 47680);
        let text = serde_json::to_string(&state).unwrap();
        assert!(!text.contains("dataset"), "no field until the app mirrors one");
        state.dataset = DatasetMirror { id: "a1-B_".into(), name: " Home\n ".into(), renamed_at: 5 }.checked();
        let back = SyncState::parse(&serde_json::to_string(&state).unwrap(), 47680).unwrap();
        assert_eq!(back.dataset, Some(DatasetMirror { id: "a1-B_".into(), name: "Home".into(), renamed_at: 5 }));
        assert!(back.other.is_empty());
        assert_eq!(DatasetMirror { id: "a b".into(), name: "x".into(), renamed_at: 0 }.checked(), None);
        assert_eq!(DatasetMirror { id: "a".into(), name: " ".into(), renamed_at: 0 }.checked(), None);
    }

    #[test]
    fn the_profiles_mirror_is_optional_checked_and_each_id_once() {
        let mut state = SyncState::create(&[1], &[2], 47680);
        assert!(!serde_json::to_string(&state).unwrap().contains("profiles"), "missing: not known");
        let home = DatasetMirror { id: "a".into(), name: "Home".into(), renamed_at: 0 };
        let work = DatasetMirror { id: "b".into(), name: " Work ".into(), renamed_at: 3 };
        let bad = DatasetMirror { id: "c d".into(), name: "x".into(), renamed_at: 0 };
        state.profiles = Some(checked_profiles(vec![home.clone(), bad, work, home.clone()]));
        let back = SyncState::parse(&serde_json::to_string(&state).unwrap(), 47680).unwrap();
        assert_eq!(back.profiles, Some(vec![home, DatasetMirror { id: "b".into(), name: "Work".into(), renamed_at: 3 }]));
        // (none now: an empty list, not "not known")
        state.profiles = Some(vec![]);
        let back = SyncState::parse(&serde_json::to_string(&state).unwrap(), 47680).unwrap();
        assert_eq!(back.profiles, Some(vec![]));
        let many = (0..150).map(|i| DatasetMirror { id: format!("p{i}"), name: "n".into(), renamed_at: 0 }).collect();
        assert_eq!(checked_profiles(many).len(), MAX_PROFILES);
    }

    #[test]
    fn helpers() {
        assert_eq!(unhex(&hex(&[0, 15, 255])), Some(vec![0, 15, 255]));
        assert_eq!(unhex("abc"), None);
        assert_eq!(unhex("zz"), None);
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "ab"));
        assert_eq!(sha256_hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn a_pcs_last_address_becomes_its_first_address() {
        let text = r#"{"deviceId":"00000000000000aa","name":"Desk","certificate":"00","privateKey":"00","iceUfrag":"u","icePass":"p","port":1,"tcpPort":2,
            "pcs":[{"id":"a","name":"A","fingerprint":"f","pairedAt":1,"lastAddress":"192.168.1.20:47680"},{"id":"b","name":"B","fingerprint":"g","pairedAt":1,"lastAddress":null}]}"#;
        let state = SyncState::parse(text, 47680).unwrap();
        assert_eq!(state.pcs[0].addresses.0.iter().map(|a| a.address.as_str()).collect::<Vec<_>>(), ["192.168.1.20:47680"]);
        assert!(state.pcs[1].addresses.0.is_empty());
        assert!(state.other.is_empty() && !serde_json::to_string(&state).unwrap().contains("lastAddress"));
    }

    #[test]
    fn the_startup_choice_is_optional() {
        let mut state = SyncState::create(&[1], &[2], 47680);
        let text = serde_json::to_string(&state).unwrap();
        assert!(!text.contains("startup") && !text.contains("lastEnabled"), "nothing until chosen");
        state.startup = Some("last".into());
        state.last_enabled = true;
        let back = SyncState::parse(&serde_json::to_string(&state).unwrap(), 47680).unwrap();
        assert_eq!((back.startup.as_deref(), back.last_enabled), (Some("last"), true));
        assert!(back.other.is_empty());
    }

    #[test]
    fn blocking() {
        let mut state = SyncState::create(&[1], &[2], 47680);
        state.block(BlockedDevice { id: "pc1".into(), name: "X".into(), kind: "pc".into(), fingerprint: Some("fp".into()), blocked_at: 1 });
        assert!(state.is_blocked("pc1", None));
        assert!(state.is_blocked("other-id", Some("fp")));
        assert!(!state.is_blocked("other-id", Some("fp2")));
        // pairing it on purpose unblocks it
        state.pair_pc(PairedPc::new("pc2".into(), "X".into(), "fp".into(), 1));
        assert!(state.blocked.is_empty());
        state.block(BlockedDevice { id: "ph".into(), name: "P".into(), kind: "phone".into(), fingerprint: None, blocked_at: 1 });
        assert!(state.unblock("ph") && !state.unblock("ph"));
    }

    #[test]
    fn a_full_list_of_pinned_addresses_keeps_the_new_one_waiting() {
        let mut pc = PairedPc::new("a".into(), "A".into(), "f".into(), 0);
        for i in 0..8 {
            assert!(pc.learn(format!("10.0.0.{i}:1").parse().unwrap(), 1, false));
            pc.addresses.set(&format!("10.0.0.{i}:1"), None, true);
        }
        assert!(pc.learn("100.64.0.1:1".parse().unwrap(), 2, false));
        assert_eq!(pc.waiting_address.as_deref(), Some("100.64.0.1:1"));
        assert!(!pc.learn("100.64.0.1:1".parse().unwrap(), 2, false));
        pc.addresses.remove("10.0.0.0:1");
        assert!(pc.learn("100.64.0.1:1".parse().unwrap(), 3, false));
        assert_eq!(pc.waiting_address, None);
    }

    #[test]
    fn pairing_replaces_the_same_phone() {
        let mut state = SyncState::create(&[1], &[2], 47680);
        let phone = |name: &str| Phone { id: "p1".into(), name: name.into(), token_hash: "h".into(), paired_at: 0 };
        state.pair_phone(phone("old"));
        state.pair_phone(phone("new"));
        assert_eq!(state.phones.len(), 1);
        assert_eq!(state.phone("p1").unwrap().name, "new");
        assert!(state.forget_phone("p1"));
        assert!(!state.forget_phone("p1"));
    }
}
