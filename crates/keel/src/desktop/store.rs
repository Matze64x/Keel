//! The desktop app's working copy, in files in its data folder (`workspace/`), where Keel's desktop
//! app can sync it while the app is closed (the webview's IndexedDB is the browser engine's own,
//! no other program can read it).
//!
//! A key-value store with atomic commits, holding exactly what keel/workspace stored in IndexedDB
//! (the same keys, each value as JSON text): each value is a file `blobs/<sha256 of the text>`,
//! and `index.json` (`{ "version": 1, "keys": { key: blob }, "revisions": { key: n } }`) says
//! which. The revision of a value (keel/workspace's revision check) is passed with it and kept in
//! the index: the values are never parsed here. A commit writes the new
//! blobs, then replaces `index.json` atomically, then deletes the blobs no key refers to any more:
//! a crash leaves either the old state or the new one (and at most a few unused blobs, removed by
//! the next `open`). Equal values share a blob (a device's base is usually the working copy).
//!
//! The app and Keel's desktop app (syncing for it while it's closed) may both use an app's store:
//! the data lock (`data_lock`) keeps each commit whole against the other process, and a commit
//! checks the revision it was based on (a stale one is refused, and the workspace reloads). The
//! index is read anew by each operation: after Keel synced while the app was closed, the app sees it.

use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use super::data_dir::DataDir;

pub const STORE_DIR: &str = "workspace";
const INDEX_FILE: &str = "index.json";
const BLOBS_DIR: &str = "blobs";
const VERSION: u32 = 1;

/// The error a commit gives when the revision check failed (keel/workspace's `StaleWorkspaceError`)
pub const STALE: &str = "keel:stale";
/// The start of an error for a store that can't be read (keel/workspace: unreadable data, Clear helps)
pub const DAMAGED: &str = "keel:damaged ";
/// The start of an error for a store written by a newer version (updating the app helps)
pub const NEWER: &str = "keel:newer ";
/// Where a commit puts a damaged store before starting a new one (`workspace-damaged-<unix seconds>`)
const DAMAGED_DIR: &str = "workspace-damaged-";

/// One operation at a time (per process: the lock keeps other processes out)
static BUSY: Mutex<()> = Mutex::new(());
/// Taken around a commit across processes (the app and Keel's desktop app, which syncs the app's data
/// while it's closed, may both write it for a moment when the app opens or closes)
const LOCK_FILE: &str = "workspace.lock";

/// Holds the data folder's lock until dropped (an OS file lock: let go if the process ends):
/// exclusive for what writes or removes files (`commit`, `open`), shared for `read`
fn data_lock(dir: &Path, exclusive: bool) -> Result<std::fs::File, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Can't create {}: {e}", dir.display()))?;
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(LOCK_FILE)).map_err(|e| format!("Can't open the data's lock: {e}"))?;
    if exclusive { file.lock() } else { file.lock_shared() }.map_err(|e| format!("Can't lock the data: {e}"))?;
    Ok(file)
}

fn commit_lock(dir: &Path) -> Result<std::fs::File, String> {
    data_lock(dir, true)
}

#[derive(Serialize, Deserialize, Default)]
struct Index {
    version: u32,
    keys: BTreeMap<String, String>,
    /// The revision passed with a key's value (missing: 0)
    #[serde(default)]
    revisions: BTreeMap<String, u64>,
    /// Fields a newer version adds, kept as they are
    #[serde(flatten)]
    other: serde_json::Map<String, serde_json::Value>,
}

/// A change in a commit, applied in order
#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(untagged)]
pub enum Op {
    /// `revision`: the value's revision, for the check of a later commit
    Put {
        put: String,
        value: String,
        #[serde(default)]
        revision: Option<u64>,
    },
    Delete { delete: String },
    DeletePrefix {
        #[serde(rename = "deletePrefix")]
        delete_prefix: String,
    },
}

/// A commit applies only if the value at `key` (JSON) has this `revision` (missing: 0)
#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Check {
    pub key: String,
    pub revision: u64,
}

#[derive(Serialize, Debug, Default, PartialEq, Eq)]
pub struct Read {
    /// The keys asked for that have a value
    pub values: BTreeMap<String, String>,
    /// For each prefix asked for, its keys and values (in key order)
    pub ranges: BTreeMap<String, Vec<(String, String)>>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Opened {
    /// There's no store yet (keel/workspace moves the data from IndexedDB into it)
    pub fresh: bool,
}

pub fn store_dir(dir: &Path) -> PathBuf {
    dir.join(STORE_DIR)
}

fn blob_path(store: &Path, blob: &str) -> PathBuf {
    store.join(BLOBS_DIR).join(blob)
}

fn read_index(store: &Path) -> Result<Option<Index>, String> {
    let path = store.join(INDEX_FILE);
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            let index: Index = serde_json::from_str(&text).map_err(|e| format!("{DAMAGED}{} is damaged: {e}", path.display()))?;
            if index.version > VERSION {
                return Err(format!("{NEWER}{} was written by a newer version: update the app.", path.display()));
            }
            Ok(Some(index))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Can't read {}: {e}", path.display())),
    }
}

/// The index for a commit: a damaged one is put aside (kept for recovery) and a new store begun,
/// so clearing the unreadable data works
fn index_for_commit(dir: &Path, store: &Path) -> Result<Index, String> {
    match read_index(store) {
        Ok(index) => Ok(index.unwrap_or_default()),
        Err(e) if e.starts_with(DAMAGED) => {
            let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let aside = dir.join(format!("{DAMAGED_DIR}{seconds}"));
            std::fs::rename(store, &aside).map_err(|e| format!("Can't move the damaged {} aside: {e}", store.display()))?;
            log::warn!("The damaged store was moved to {}", aside.display());
            Ok(Index::default())
        }
        Err(e) => Err(e),
    }
}

fn read_blob(store: &Path, blob: &str) -> Result<String, String> {
    let path = blob_path(store, blob);
    std::fs::read_to_string(&path).map_err(|e| format!("{DAMAGED}Can't read {}: {e}", path.display()))
}

/// Flushes a directory's entries (renames, removals) to disk, so they land in the order made (Unix;
/// Windows has no handle on a directory for this, NTFS journals them in order)
fn sync_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    std::fs::File::open(dir).and_then(|d| d.sync_all()).map_err(|e| format!("Can't save {}: {e}", dir.display()))?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

fn blob_name(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether the app's store exists (Keel's desktop app works only on one the app made: an empty one
/// it made would keep the app from moving its data out of IndexedDB)
pub fn exists(dir: &Path) -> bool {
    store_dir(dir).join(INDEX_FILE).is_file()
}

/// Whether there's a store, and removes the blobs no key refers to (left by a crash mid-commit).
pub fn open(dir: &Path) -> Result<Opened, String> {
    let _busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    // (it removes blobs no index names: another process's commit may be writing new ones)
    let _locked = data_lock(dir, true)?;
    let store = store_dir(dir);
    let Some(index) = read_index(&store)? else {
        return Ok(Opened { fresh: true });
    };
    let used: BTreeSet<&str> = index.keys.values().map(String::as_str).collect();
    if let Ok(entries) = std::fs::read_dir(store.join(BLOBS_DIR)) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if !used.contains(name.to_string_lossy().as_ref()) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(Opened { fresh: false })
}

/// The values of `keys`, and of every key starting with one of `prefixes`
pub fn read(dir: &Path, keys: &[String], prefixes: &[String]) -> Result<Read, String> {
    let _busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    // (another process's commit removes the blobs the old index named)
    let _locked = data_lock(dir, false)?;
    let store = store_dir(dir);
    let mut read = Read::default();
    let Some(index) = read_index(&store)? else {
        for prefix in prefixes {
            read.ranges.insert(prefix.clone(), Vec::new());
        }
        return Ok(read);
    };
    for key in keys {
        if let Some(blob) = index.keys.get(key) {
            read.values.insert(key.clone(), read_blob(&store, blob)?);
        }
    }
    for prefix in prefixes {
        let mut range = Vec::new();
        for (key, blob) in index.keys.range::<String, _>(prefix.clone()..).take_while(|(k, _)| k.starts_with(prefix.as_str())) {
            range.push((key.clone(), read_blob(&store, blob)?));
        }
        read.ranges.insert(prefix.clone(), range);
    }
    Ok(read)
}

/// Applies `ops` in order, all or nothing, if `check` holds (else the error is [`STALE`]). Makes the
/// store if there's none (also with no `ops`).
pub fn commit(dir: &Path, check: &Check, ops: &[Op]) -> Result<(), String> {
    let _busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    let _locked = commit_lock(dir)?;
    let store = store_dir(dir);
    let mut index = index_for_commit(dir, &store)?;
    if index.revisions.get(&check.key).copied().unwrap_or(0) != check.revision {
        return Err(STALE.into());
    }
    let before: BTreeSet<String> = index.keys.values().cloned().collect();
    let mut new_blobs: BTreeMap<String, &str> = BTreeMap::new();
    for op in ops {
        match op {
            Op::Put { put, value, revision } => {
                let blob = blob_name(value);
                new_blobs.entry(blob.clone()).or_insert(value);
                index.keys.insert(put.clone(), blob);
                match revision {
                    Some(revision) => index.revisions.insert(put.clone(), *revision),
                    None => index.revisions.remove(put),
                };
            }
            Op::Delete { delete } => {
                index.keys.remove(delete);
                index.revisions.remove(delete);
            }
            Op::DeletePrefix { delete_prefix } => {
                index.keys.retain(|k, _| !k.starts_with(delete_prefix.as_str()));
                index.revisions.retain(|k, _| !k.starts_with(delete_prefix.as_str()));
            }
        }
    }
    let after: BTreeSet<String> = index.keys.values().cloned().collect();
    std::fs::create_dir_all(store.join(BLOBS_DIR)).map_err(|e| format!("Can't create {}: {e}", store.display()))?;
    for (blob, text) in &new_blobs {
        // (a blob's name is its content: one that exists is already right; one no key keeps isn't needed)
        let path = blob_path(&store, blob);
        if after.contains(blob) && !path.exists() {
            super::write_atomic(&path, text.as_bytes()).map_err(|e| format!("Can't save {}: {e}", path.display()))?;
        }
    }
    // (the blobs are on disk before the index that names them)
    sync_dir(&store.join(BLOBS_DIR))?;
    index.version = VERSION;
    let text = serde_json::to_string(&index).map_err(|e| e.to_string())?;
    let path = store.join(INDEX_FILE);
    super::write_atomic(&path, text.as_bytes()).map_err(|e| format!("Can't save {}: {e}", path.display()))?;
    // (and the new index before the old blobs go)
    sync_dir(&store)?;
    for blob in before.difference(&after) {
        let _ = std::fs::remove_file(blob_path(&store, blob));
    }
    Ok(())
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.try_state::<DataDir>().ok_or("The data folder isn't known.")?.path.clone())
}

#[tauri::command(async)]
pub fn workspace_open(app: AppHandle) -> Result<Opened, String> {
    open(&data_dir(&app)?)
}

#[tauri::command(async)]
pub fn workspace_read(app: AppHandle, keys: Vec<String>, prefixes: Vec<String>) -> Result<Read, String> {
    read(&data_dir(&app)?, &keys, &prefixes)
}

#[tauri::command(async)]
pub fn workspace_commit(app: AppHandle, check: Check, ops: Vec<Op>) -> Result<(), String> {
    commit(&data_dir(&app)?, &check, &ops)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(key: &str, value: &str) -> Op {
        Op::Put { put: key.into(), value: value.into(), revision: None }
    }
    fn put_at(key: &str, value: &str, revision: u64) -> Op {
        Op::Put { put: key.into(), value: value.into(), revision: Some(revision) }
    }
    fn check(key: &str, revision: u64) -> Check {
        Check { key: key.into(), revision }
    }
    fn blobs(dir: &Path) -> usize {
        std::fs::read_dir(store_dir(dir).join(BLOBS_DIR)).map(|d| d.count()).unwrap_or(0)
    }

    #[test]
    fn fresh_then_committed_and_read_back() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(open(dir.path()).unwrap(), Opened { fresh: true });
        assert_eq!(read(dir.path(), &["w".into()], &["r:".into()]).unwrap().ranges["r:"], vec![]);
        // (an empty commit makes the store)
        commit(dir.path(), &check("w", 0), &[]).unwrap();
        assert_eq!(open(dir.path()).unwrap(), Opened { fresh: false });
        commit(dir.path(), &check("w", 0), &[put_at("w", r#"{"revision":1,"x":"a"}"#, 1), put("r:b", "\"B\""), put("r:a", "\"A\""), put("s", "\"other\"")]).unwrap();
        let got = read(dir.path(), &["w".into(), "missing".into()], &["r:".into()]).unwrap();
        assert_eq!(got.values, BTreeMap::from([("w".to_string(), r#"{"revision":1,"x":"a"}"#.to_string())]));
        assert_eq!(got.ranges["r:"], vec![("r:a".to_string(), "\"A\"".to_string()), ("r:b".to_string(), "\"B\"".to_string())]);
    }

    #[test]
    fn a_commit_waits_for_another_process_holding_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        // (another process: a lock through another open file waits the same way)
        let held = commit_lock(dir.path()).unwrap();
        let path = dir.path().to_path_buf();
        let committing = std::thread::spawn(move || commit(&path, &check("w", 0), &[put_at("w", "1", 1)]));
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!committing.is_finished(), "waits for the lock");
        drop(held);
        committing.join().unwrap().unwrap();
        assert_eq!(read(dir.path(), &["w".into()], &[]).unwrap().values["w"], "1");
    }

    #[test]
    fn a_stale_revision_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        commit(dir.path(), &check("w", 0), &[put_at("w", r#"{"revision":1}"#, 1)]).unwrap();
        assert_eq!(commit(dir.path(), &check("w", 0), &[put_at("w", r#"{"revision":1,"lost":true}"#, 1)]), Err(STALE.to_string()));
        // (a lone surrogate, as JSON.stringify writes it: the values are never parsed)
        commit(dir.path(), &check("w", 1), &[put_at("w", r#"{"revision":2,"t":"a\ud83d b"}"#, 2)]).unwrap();
        commit(dir.path(), &check("w", 2), &[put_at("w", r#"{"revision":3}"#, 3)]).unwrap();
        assert_eq!(read(dir.path(), &["w".into()], &[]).unwrap().values["w"], r#"{"revision":3}"#);
        // (a deleted key counts as 0 again)
        commit(dir.path(), &check("w", 3), &[Op::Delete { delete: "w".into() }]).unwrap();
        commit(dir.path(), &check("w", 0), &[]).unwrap();
    }

    #[test]
    fn ops_apply_in_order_and_unused_blobs_go() {
        let dir = tempfile::tempdir().unwrap();
        commit(dir.path(), &check("w", 0), &[put("r:1", "\"one\""), put("r:2", "\"two\""), put("b:p", "\"one\"")]).unwrap();
        // (equal values share a blob)
        assert_eq!(blobs(dir.path()), 2);
        commit(dir.path(), &check("w", 0), &[Op::DeletePrefix { delete_prefix: "r:".into() }, put("r:3", "\"three\""), Op::Delete { delete: "b:p".into() }]).unwrap();
        let got = read(dir.path(), &["b:p".into()], &["r:".into()]).unwrap();
        assert!(got.values.is_empty());
        assert_eq!(got.ranges["r:"], vec![("r:3".to_string(), "\"three\"".to_string())]);
        assert_eq!(blobs(dir.path()), 1);
    }

    #[test]
    fn open_removes_blobs_a_crash_left() {
        let dir = tempfile::tempdir().unwrap();
        commit(dir.path(), &check("w", 0), &[put("w", "{}")]).unwrap();
        std::fs::write(store_dir(dir.path()).join(BLOBS_DIR).join("leftover"), "x").unwrap();
        open(dir.path()).unwrap();
        assert_eq!(blobs(dir.path()), 1);
        assert_eq!(read(dir.path(), &["w".into()], &[]).unwrap().values["w"], "{}");
    }

    #[test]
    fn a_newer_index_is_an_error_and_a_damaged_one_is_put_aside_by_a_commit() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(store_dir(dir.path())).unwrap();
        std::fs::write(store_dir(dir.path()).join(INDEX_FILE), r#"{"version":2,"keys":{}}"#).unwrap();
        assert!(read(dir.path(), &[], &[]).unwrap_err().starts_with(NEWER));
        assert!(commit(dir.path(), &check("w", 0), &[]).unwrap_err().starts_with(NEWER));
        std::fs::write(store_dir(dir.path()).join(INDEX_FILE), "{").unwrap();
        assert!(open(dir.path()).unwrap_err().starts_with(DAMAGED));
        assert!(read(dir.path(), &["w".into()], &[]).unwrap_err().starts_with(DAMAGED));
        // (clearing: a new store; the damaged one is kept next to it)
        commit(dir.path(), &check("w", 0), &[put_at("w", "{}", 1)]).unwrap();
        assert_eq!(read(dir.path(), &["w".into()], &[]).unwrap().values["w"], "{}");
        let aside: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with(DAMAGED_DIR)).collect();
        assert_eq!(aside.len(), 1);
        assert_eq!(std::fs::read_to_string(aside[0].path().join(INDEX_FILE)).unwrap(), "{");
    }

    #[test]
    fn a_missing_blob_is_damaged_data_and_a_commit_still_works() {
        let dir = tempfile::tempdir().unwrap();
        commit(dir.path(), &check("w", 0), &[put_at("w", "{\"a\":1}", 1)]).unwrap();
        std::fs::remove_dir_all(store_dir(dir.path()).join(BLOBS_DIR)).unwrap();
        assert!(read(dir.path(), &["w".into()], &[]).unwrap_err().starts_with(DAMAGED));
        commit(dir.path(), &check("w", 1), &[put_at("w", "{}", 2)]).unwrap();
        assert_eq!(read(dir.path(), &["w".into()], &[]).unwrap().values["w"], "{}");
    }

    #[test]
    fn ops_from_the_page() {
        let ops: Vec<Op> = serde_json::from_str(r#"[{"put":"k","value":"1"},{"put":"h","value":"{}","revision":4},{"delete":"k"},{"deletePrefix":"p:"}]"#).unwrap();
        assert_eq!(ops, vec![put("k", "1"), put_at("h", "{}", 4), Op::Delete { delete: "k".into() }, Op::DeletePrefix { delete_prefix: "p:".into() }]);
    }
}
