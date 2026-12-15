//! While the app runs it holds a lock on `keel.lock` in its data folder, so Keel's own desktop app
//! (which manages every app's pairings) changes an app's files only while that app is closed, and
//! knows an app whose version doesn't hold the lock yet (no `keel.lock`: it never ran with it).
//!
//! The lock is the operating system's (advisory, released when the process ends, even if it's
//! killed): `std::fs::File::try_lock`.
//!
//! An app that finds its lock taken at its start writes `keel.want` next to it (again every second
//! while it waits): Keel answering phones in the app's place lets go of the lock and the app's port
//! at once (`wanted`), so the app starts on its usual port. The app removes the file once it holds
//! the lock, and writes `STEPS_ASIDE` into `keel.lock` then: Keel answers phones only for an app
//! whose last run wrote it (an older one never writes `keel.want`: it would start on another port
//! while Keel kept its own).

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;
use std::time::Duration;

/// The lock file in the app's data folder
pub const LOCK_FILE: &str = "keel.lock";

/// Written by an app waiting for its lock at its start (see the module's comment)
pub const WANT_FILE: &str = "keel.want";

/// An app touches `keel.want` this often while it waits
const WANT_EVERY: Duration = Duration::from_secs(1);

/// What an app that writes `keel.want` keeps in `keel.lock` (older ones leave it empty)
pub const STEPS_ASIDE: &[u8] = b"keel.want\n";

fn want(dir: &Path) {
    // (a byte: a rewrite of an empty file might not change its time everywhere)
    let _ = std::fs::write(dir.join(WANT_FILE), b"1");
}

/// Marks the held lock file as written by an app that asks for its lock (see `STEPS_ASIDE`)
fn mark(file: &File) {
    use std::io::{Seek, Write};
    let mut f = file;
    let _ = f.set_len(0).and_then(|()| f.rewind()).and_then(|_| f.write_all(STEPS_ASIDE));
}

/// Whether the closed app's last run asks for its lock when it's taken (unlocked: a test's check)
#[cfg(test)]
fn steps_aside(dir: &Path) -> bool {
    std::fs::read(dir.join(LOCK_FILE)).is_ok_and(|text| text == STEPS_ASIDE)
}

fn wanted_no_more(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(WANT_FILE));
}

/// Whether the app with data folder `dir` waits for its lock right now (it touched `keel.want` in
/// the last 3 s): whoever holds the lock should let go
pub fn wanted(dir: &Path) -> bool {
    std::fs::metadata(dir.join(WANT_FILE))
        .and_then(|m| m.modified())
        .is_ok_and(|at| at.elapsed().map_or(true, |age| age < WANT_EVERY * 3))
}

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
    for i in 0..30u32 {
        match file.try_lock() {
            Ok(()) => {
                if i > 0 {
                    wanted_no_more(dir);
                }
                mark(&file);
                return Some(AppLock(file));
            }
            Err(TryLockError::WouldBlock) => {
                if i.is_multiple_of(10) {
                    want(dir);
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(TryLockError::Error(e)) => {
                log::warn!("can't lock {}: {e}", dir.join(LOCK_FILE).display());
                return None;
            }
        }
    }
    log::warn!("{} is locked: starting, and taking the lock once it's free", dir.join(LOCK_FILE).display());
    let path = dir.join(LOCK_FILE);
    let dir = dir.to_path_buf();
    let _ = std::thread::Builder::new().name("keel-lock".into()).spawn(move || {
        let mut tries = 0u32;
        loop {
            match file.try_lock() {
                Ok(()) => {
                    log::info!("{} locked", path.display());
                    wanted_no_more(&dir);
                    mark(&file);
                    // (held until the app exits)
                    std::mem::forget(file);
                    return;
                }
                Err(TryLockError::WouldBlock) => {
                    if tries.is_multiple_of(4) {
                        want(&dir);
                    }
                    tries = tries.wrapping_add(1);
                    std::thread::sleep(Duration::from_millis(250));
                }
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
pub struct Locked(File);

impl Locked {
    /// Whether the closed app's last run asks for its lock when it's taken (`STEPS_ASIDE`). Read
    /// through this handle: Windows refuses reading a locked range through another one.
    pub fn steps_aside(&self) -> bool {
        use std::io::{Read, Seek};
        let mut f = &self.0;
        let mut text = Vec::new();
        f.rewind().and_then(|_| f.take(64).read_to_end(&mut text)).is_ok() && text == STEPS_ASIDE
    }
}

/// Makes a new data folder for an app that never ran (Keel installed it), with its lock file as the
/// app's latest version leaves it (`STEPS_ASIDE`): it counts as closed from then on. Fails if the
/// folder exists already.
pub fn make_folder(dir: &Path) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::create_dir(dir)?;
    let mut file = OpenOptions::new().write(true).create_new(true).open(dir.join(LOCK_FILE))?;
    file.write_all(STEPS_ASIDE)
}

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
    fn a_folder_keel_makes_for_a_new_app_counts_as_closed_and_is_made_once() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("matze64x.cogito");
        make_folder(&dir).unwrap();
        assert_eq!(state(&dir), AppState::Closed);
        assert!(lock_closed(&dir).unwrap().steps_aside());
        assert!(make_folder(&dir).is_err());
    }

    #[test]
    fn running_closed_or_unknown() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(state(dir.path()), AppState::Unknown);
        assert!(!steps_aside(dir.path()));
        let held = hold(dir.path()).unwrap();
        assert_eq!(state(dir.path()), AppState::Running);
        assert!(matches!(lock_closed(dir.path()), Err(AppState::Running)));
        drop(held);
        assert_eq!(state(dir.path()), AppState::Closed);
        assert!(steps_aside(dir.path()));
        // while another process changes its files, the app waits for the lock and says so
        let locked = lock_closed(dir.path()).unwrap();
        assert!(!wanted(dir.path()));
        let path = dir.path().to_path_buf();
        let waiting = std::thread::spawn(move || hold(&path).is_some());
        std::thread::sleep(Duration::from_millis(300));
        assert!(wanted(dir.path()));
        drop(locked);
        assert!(waiting.join().unwrap());
        // (no longer once it holds it)
        assert!(!wanted(dir.path()));
        assert!(!dir.path().join(WANT_FILE).exists());
    }

    #[test]
    fn taken_late_when_it_stays_locked_at_the_start() {
        let dir = tempfile::tempdir().unwrap();
        let first = hold(dir.path()).unwrap();
        // (the previous run still holds it after the 3 s wait: started without it)
        assert!(hold(dir.path()).is_none());
        // (it still asks for it meanwhile)
        std::thread::sleep(Duration::from_millis(1500));
        assert!(wanted(dir.path()));
        drop(first);
        // the second takes it as soon as it's free: running, not closed
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while state(dir.path()) != AppState::Running {
            assert!(std::time::Instant::now() < deadline, "the lock wasn't taken");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
