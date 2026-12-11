//! What the desktop app keeps for syncing, in `sync.json` in its data folder: its identity (device
//! id, name, the key phones pin, fixed ICE credentials and port, so a phone's stored pairing stays
//! valid across restarts), the paired phones (their tokens only as SHA-256 hashes) and the paired
//! PCs (their certificates' fingerprints).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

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
    /// "ip:port" it was reached at last (besides finding it on the network)
    #[serde(default)]
    pub last_address: Option<String>,
    /// When it refused to sync with this PC (Unix seconds): not asked again until the user says so.
    /// Added 2026-12-11 (asking a PC that doesn't know this one yet).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused_at: Option<u64>,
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
    /// PCs and phones the user removed (their ids): one that asks to sync again is refused without
    /// asking the user; pairing again takes it off. Added 2026-12-11.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed: Vec<String>,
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
            removed: Vec::new(),
            other: serde_json::Map::new(),
        }
    }

    /// Reads `sync.json`. A file from before PCs synced has no `tcpPort` (and no `pcs`): it gets
    /// `default_port`, the app's (`Config::default_port`), as it did when the port was a constant.
    pub fn parse(text: &str, default_port: u16) -> serde_json::Result<Self> {
        let mut value: serde_json::Value = serde_json::from_str(text)?;
        if let Some(fields) = value.as_object_mut() {
            fields.entry("tcpPort").or_insert(default_port.into());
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
        let text = serde_json::to_string_pretty(self).map_err(std::io::Error::other)?;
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

    pub fn pc(&self, id: &str) -> Option<&PairedPc> {
        self.pcs.iter().find(|p| p.id == id)
    }

    /// Adds or replaces a paired PC.
    pub fn pair_pc(&mut self, pc: PairedPc) {
        self.removed.retain(|r| *r != pc.id);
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
