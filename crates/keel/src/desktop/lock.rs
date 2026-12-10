//! While the app runs it holds a lock on `keel.lock` in its data folder, so Keel's own desktop app
//! (which manages every app's pairings) changes an app's files only while that app is closed, and
//! knows an app whose version doesn't hold the lock yet (no `keel.lock`: it never ran with it).
//!
//! The lock is the operating system's (advisory, released when the process ends, even if it's
//! killed): `std::fs::File::try_lock`.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;
use std::time::Duration;

/// The lock file in the app's data folder
pub const LOCK_FILE: &str = "keel.lock";

/// The app's hold on its lock, kept as Tauri state for as long as the app runs
pub struct AppLock(#[allow(dead_code)] File);

/// Takes the lock in `dir`. Keel's desktop app holds it only for a moment while it changes the
/// app's files: so this waits a little. If it's still taken (e.g. the previous run still installing
/// an update), the app starts anyway and a thread takes the lock as soon as it's free (kept until
/// the app exits), so Keel never sees a running app as closed for longer than that.
pub fn hold(dir: &Path) -> Option<AppLock> {
    let file = match std::fs::create_dir_all(dir).and_then(|()| open(dir)) {
        Ok(file) => file,
        Err(e) => {
            log::warn!("can't open {}: {e}", dir.join(LOCK_FILE).display());
            return None;
        }
    };
    for _ in 0..30 {
        match file.try_lock() {
            Ok(()) => return Some(AppLock(file)),
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(100)),
            Err(TryLockError::Error(e)) => {
                log::warn!("can't lock {}: {e}", dir.join(LOCK_FILE).display());
                return None;
            }
        }
    }
    log::warn!("{} is locked: starting, and taking the lock once it's free", dir.join(LOCK_FILE).display());
    let path = dir.join(LOCK_FILE);
    let _ = std::thread::Builder::new().name("keel-lock".into()).spawn(move || {
        loop {
            match file.try_lock() {
                Ok(()) => {
                    log::info!("{} locked", path.display());
                    // (held until the app exits)
                    std::mem::forget(file);
                    return;
                }
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(250)),
                Err(TryLockError::Error(e)) => {
                    log::warn!("can't lock {}: {e}", path.display());
                    return;
                }
            }
        }
    });
    None
}

fn open(dir: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).write(true).create(true).truncate(false).open(dir.join(LOCK_FILE))
}

/// Whether the app with data folder `dir` is running, as another process sees it
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppState {
    /// Closed: its files may be changed (while `Locked` is held)
    Closed,
    /// It's running: don't change its files
    Running,
    /// No `keel.lock`: it never ran with a version that holds it, so whether it runs can't be told
    Unknown,
}

/// Another process's lock on an app's folder, while it changes the app's files (the app waits for
/// it at its start). Released when dropped.
pub struct Locked(#[allow(dead_code)] File);

/// Locks a closed app's folder for a change; tells why not otherwise.
pub fn lock_closed(dir: &Path) -> Result<Locked, AppState> {
    if !dir.join(LOCK_FILE).is_file() {
        return Err(AppState::Unknown);
    }
    let file = open(dir).map_err(|_| AppState::Unknown)?;
    match file.try_lock() {
        Ok(()) => Ok(Locked(file)),
        Err(TryLockError::WouldBlock) => Err(AppState::Running),
        Err(TryLockError::Error(_)) => Err(AppState::Unknown),
    }
}

/// Whether the app with data folder `dir` runs (without keeping a lock)
pub fn state(dir: &Path) -> AppState {
    match lock_closed(dir) {
        Ok(_) => AppState::Closed,
        Err(state) => state,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn running_closed_or_unknown() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(state(dir.path()), AppState::Unknown);
        let held = hold(dir.path()).unwrap();
        assert_eq!(state(dir.path()), AppState::Running);
        assert!(matches!(lock_closed(dir.path()), Err(AppState::Running)));
        drop(held);
        assert_eq!(state(dir.path()), AppState::Closed);
        // while another process changes its files, the app waits for the lock
        let locked = lock_closed(dir.path()).unwrap();
        let path = dir.path().to_path_buf();
        let waiting = std::thread::spawn(move || hold(&path).is_some());
        std::thread::sleep(Duration::from_millis(300));
        drop(locked);
        assert!(waiting.join().unwrap());
    }

    #[test]
    fn taken_late_when_it_stays_locked_at_the_start() {
        let dir = tempfile::tempdir().unwrap();
        let first = hold(dir.path()).unwrap();
        // (the previous run still holds it after the 3 s wait: started without it)
        assert!(hold(dir.path()).is_none());
        drop(first);
        // the second takes it as soon as it's free: running, not closed
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while state(dir.path()) != AppState::Running {
            assert!(std::time::Instant::now() < deadline, "the lock wasn't taken");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
