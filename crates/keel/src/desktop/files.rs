//! Reading and writing the app's files: importing one, exporting one, and the backup file (the
//! commands keel/desktop invokes: text, and raw bytes for binary files such as MIDI), and
//! `write_private` for sync's state.
//!
//! Writes are atomic (temporary file in the same directory, flushed to disk, then renamed), so a
//! crash or a sync tool reading at the wrong moment never sees a half-written file: it has either
//! the old content or the new one.

use std::borrow::Cow;
use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use tauri::http::HeaderMap;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager};

use super::data_dir::DataDir;

/// Writes to the real file when `path` is a symlink, so the link (e.g. into a sync folder) stays.
fn resolve(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn split(path: &Path) -> std::io::Result<(PathBuf, OsString)> {
    let name = path.file_name().ok_or_else(|| std::io::Error::other("not a file path"))?;
    let dir = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    Ok((dir.to_path_buf(), name.to_owned()))
}

/// Atomically replaces (or creates) the file, keeping an existing file's permissions.
pub fn write_atomic(path: &Path, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    write_atomic_with(path, contents.as_ref(), false)
}

/// Like `write_atomic`, for a file only this user may read (e.g. one holding a key): on Unix it's
/// readable by the owner only from the start, not just after it was written.
pub fn write_private(path: &Path, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    write_atomic_with(path, contents.as_ref(), true)
}

fn write_atomic_with(path: &Path, contents: &[u8], private: bool) -> std::io::Result<()> {
    let path = resolve(path);
    let (dir, name) = split(&path)?;
    // the process id makes the name unique per app instance; the app writes one file at a time
    let tmp = dir.join(format!(".{}.tmp{}", name.to_string_lossy(), std::process::id()));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::OpenOptionsExt;
            // (a leftover temp file keeps its mode: remove it first)
            let _ = fs::remove_file(&tmp);
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(contents)?;
        file.sync_all()?;
        drop(file);
        if !private && let Ok(metadata) = fs::metadata(&path) {
            fs::set_permissions(&tmp, metadata.permissions())?;
        }
        fs::rename(&tmp, &path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

// Commands run on a worker thread (async), so slow disks don't freeze the window.

#[tauri::command(async)]
pub fn read_file(path: PathBuf) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("Can't read {}: {e}", path.display()))
}

#[tauri::command(async)]
pub fn write_file(path: PathBuf, contents: String) -> Result<(), String> {
    write_atomic(&path, &contents).map_err(|e| format!("Can't write {}: {e}", path.display()))
}

/// The file's bytes, unchanged: a raw response (an `ArrayBuffer` in the page), not a JSON array.
#[tauri::command(async)]
pub fn read_file_bytes(path: PathBuf) -> Result<Response, String> {
    fs::read(&path).map(Response::new).map_err(|e| format!("Can't read {}: {e}", path.display()))
}

/// Writes the request's raw body (`invoke('write_file_bytes', bytes, { headers: { path } })`)
/// atomically to the path in the `path` header, percent-encoded (`encodeURIComponent`: a header
/// holds ASCII only).
#[tauri::command(async)]
pub fn write_file_bytes(request: Request<'_>) -> Result<(), String> {
    let path = path_header(request.headers())?;
    let bytes = body_bytes(request.body())?;
    write_atomic(&path, bytes.as_ref()).map_err(|e| format!("Can't write {}: {e}", path.display()))
}

fn path_header(headers: &HeaderMap) -> Result<PathBuf, String> {
    let value = headers.get("path").ok_or("No path given")?;
    let encoded = value.to_str().map_err(|_| "The path isn't percent-encoded".to_string())?;
    percent_decode(encoded).map(PathBuf::from)
}

fn body_bytes(body: &InvokeBody) -> Result<Cow<'_, [u8]>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(Cow::Borrowed(bytes)),
        // Tauri's postMessage fallback (when the webview blocks its custom protocol) sends a JSON array
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map(Cow::Owned).map_err(|e| format!("Not bytes: {e}")),
    }
}

/// Decodes `encodeURIComponent`'s encoding: `%XX` is a byte of the UTF-8 text, everything else
/// stands for itself. An error for a `%` without two hex digits after it, or bytes that aren't UTF-8.
pub fn percent_decode(encoded: &str) -> Result<String, String> {
    let malformed = || format!("Malformed path encoding: {encoded}");
    let hex = |b: u8| (b as char).to_digit(16);
    let input = encoded.as_bytes();
    let mut bytes = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'%' {
            let high = input.get(i + 1).copied().and_then(hex).ok_or_else(malformed)?;
            let low = input.get(i + 2).copied().and_then(hex).ok_or_else(malformed)?;
            bytes.push((high * 16 + low) as u8);
            i += 3;
        } else {
            bytes.push(input[i]);
            i += 1;
        }
    }
    String::from_utf8(bytes).map_err(|_| malformed())
}

#[tauri::command(async)]
pub fn file_exists(path: PathBuf) -> bool {
    path.exists()
}

/// Where the app keeps its own data, and whether that's the portable folder (for the settings).
#[tauri::command]
pub fn data_location(app: AppHandle) -> Option<(PathBuf, bool)> {
    app.try_state::<DataDir>().map(|d| (d.path.clone(), d.portable))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    #[test]
    fn creates_and_replaces_atomically_and_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        write_atomic(&path, "first").unwrap();
        write_atomic(&path, "second ü€").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second ü€");
        assert_eq!(names(dir.path()), vec!["data.json"]);
    }

    #[test]
    fn writes_bytes_unchanged_atomically_and_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("song.mid");
        let all: Vec<u8> = (0..=255).collect();
        write_atomic(&path, b"MThd old").unwrap();
        write_atomic(&path, &all).unwrap();
        assert_eq!(fs::read(&path).unwrap(), all);
        assert_eq!(names(dir.path()), vec!["song.mid"]);
        // (and backwards, invalid UTF-8 throughout)
        let reversed: Vec<u8> = all.iter().rev().copied().collect();
        write_atomic(&path, reversed.as_slice()).unwrap();
        assert_eq!(fs::read(&path).unwrap(), reversed);
        assert_eq!(names(dir.path()), vec!["song.mid"]);
    }

    #[test]
    fn a_failed_byte_write_leaves_the_file_and_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("song.mid");
        write_atomic(&path, [0u8, 255, 128]).unwrap();
        let blocked = dir.path().join("folder.mid");
        fs::create_dir(&blocked).unwrap();
        fs::write(blocked.join("inside"), "").unwrap();
        assert!(write_atomic(&blocked, [1u8, 2, 3]).is_err());
        assert_eq!(fs::read(&path).unwrap(), [0, 255, 128]);
        assert_eq!(names(dir.path()), vec!["folder.mid", "song.mid"]);
    }

    #[test]
    fn decodes_what_encode_uri_component_writes() {
        // (encodeURIComponent's output for each, from a browser)
        assert_eq!(percent_decode("%2Fhome%2Fme%2FMy%20Songs%2Fsong.mid").unwrap(), "/home/me/My Songs/song.mid");
        assert_eq!(percent_decode("C%3A%5CUsers%5CJ%C3%BCrgen%5CMusik%5CLied%20%E2%99%AB.mid").unwrap(), "C:\\Users\\Jürgen\\Musik\\Lied ♫.mid");
        assert_eq!(percent_decode("%E6%97%A5%E6%9C%AC%F0%9F%8E%B9.midi").unwrap(), "日本🎹.midi");
        // what it leaves as is, and lowercase hex
        assert_eq!(percent_decode("a-b_c.d!~*'()").unwrap(), "a-b_c.d!~*'()");
        assert_eq!(percent_decode("a+b%2bc%2Bd").unwrap(), "a+b+c+d");
        assert_eq!(percent_decode("").unwrap(), "");
    }

    #[test]
    fn rejects_a_malformed_encoding() {
        for bad in ["%", "a%2", "%zz", "%2g.mid", "%%41", "%C3", "%FF", "%C3%28", "%ED%A0%80"] {
            assert!(percent_decode(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn takes_the_path_from_its_header_and_the_bytes_from_the_body() {
        let mut headers = HeaderMap::new();
        assert_eq!(path_header(&headers).unwrap_err(), "No path given");
        headers.insert("path", "%2Ftmp%2F%C3%BC.mid".parse().unwrap());
        assert_eq!(path_header(&headers).unwrap(), PathBuf::from("/tmp/ü.mid"));
        headers.insert("path", "%2Ftmp%2".parse().unwrap());
        assert!(path_header(&headers).unwrap_err().starts_with("Malformed path encoding"));

        let all: Vec<u8> = (0..=255).collect();
        assert_eq!(body_bytes(&InvokeBody::Raw(all.clone())).unwrap().as_ref(), all.as_slice());
        // (the postMessage fallback)
        assert_eq!(body_bytes(&InvokeBody::Json(serde_json::json!(all))).unwrap().as_ref(), all.as_slice());
        assert_eq!(body_bytes(&InvokeBody::Json(serde_json::json!([0, 255, 7]))).unwrap().as_ref(), [0, 255, 7]);
        assert!(body_bytes(&InvokeBody::Json(serde_json::json!([256]))).is_err());
        assert!(body_bytes(&InvokeBody::Json(serde_json::json!({ "path": "x" }))).is_err());
    }

    #[test]
    fn a_failed_write_leaves_the_file_and_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        write_atomic(&path, "kept").unwrap();
        // a directory where the file should go can't be replaced by a rename
        let blocked = dir.path().join("folder.json");
        fs::create_dir(&blocked).unwrap();
        fs::write(blocked.join("inside"), "").unwrap();
        assert!(write_atomic(&blocked, "new").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "kept");
        assert_eq!(names(dir.path()), vec!["data.json", "folder.json"]);
    }

    #[test]
    #[cfg(unix)]
    fn keeps_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.json");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        write_atomic(&path, "new").unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    #[cfg(unix)]
    fn writes_through_a_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.json");
        let link = dir.path().join("link.json");
        fs::write(&real, "old").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_atomic(&link, "new").unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
    }
}
