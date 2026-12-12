//! The link between a running app and Keel's desktop app on the same PC: the app listens on
//! 127.0.0.1 (a port of the system's choosing) and writes `keel-local.json` (`{ "port", "token" }`,
//! readable by this user only) into its data folder; Keel, which knows the apps' folders, connects
//! and introduces itself with the token; the app answers `{"t":"welcome"}`. Then both send lines of
//! JSON (the messages are the pages' own: keel/sync's DesktopSync), one Keel at a time. The window
//! may start listening after Keel linked: it asks `keel_local_linked` then.
//!
//! The app's side: `setup` at the start, event `keel-local` (`{ event: "connected" | "message" |
//! "closed", text? }`), commands `keel_local_send` and `keel_local_linked`. Keel's side: [`LocalClient`].

use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

pub const LOCAL_FILE: &str = "keel-local.json";
/// How long Keel has to introduce itself
const HELLO_TIME: Duration = Duration::from_secs(5);
/// The longest line taken (a message is small: settings, a switch)
const MAX_LINE: usize = 64 * 1024;

pub fn local_path(dir: &Path) -> PathBuf {
    dir.join(LOCAL_FILE)
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct LocalFile {
    pub port: u16,
    pub token: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LocalEvent {
    /// "connected", "message" or "closed"
    pub event: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// The app's side, Tauri state: the connected Keel (its stream, and a number telling connections apart)
#[derive(Default)]
pub struct LocalLink {
    current: Arc<Mutex<Option<(u64, TcpStream)>>>,
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("random bytes");
    crate::sync::state::hex(&bytes)
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Reads one line (without its end), at most `MAX_LINE` bytes; None at the end of the stream
fn read_line<B: BufRead>(reader: &mut B) -> std::io::Result<Option<String>> {
    let mut line = Vec::new();
    let read = std::io::Read::take(&mut *reader, MAX_LINE as u64 + 1).read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if line.last() != Some(&b'\n') {
        return Err(std::io::Error::other(if line.len() > MAX_LINE { "line too long" } else { "connection ended mid-line" }));
    }
    line.pop();
    String::from_utf8(line).map(Some).map_err(std::io::Error::other)
}

fn write_line(stream: &mut TcpStream, text: &str) -> std::io::Result<()> {
    if text.contains('\n') {
        return Err(std::io::Error::other("a message is one line"));
    }
    stream.write_all(text.as_bytes())?;
    stream.write_all(b"\n")?;
    stream.flush()
}

/// The app's side at the start: listens, writes the file, and passes Keel's messages to the window.
/// A failure is logged (the app runs on without Keel's link).
pub fn setup<R: Runtime>(app: &AppHandle<R>, dir: &Path) {
    let link = LocalLink::default();
    let current = Arc::clone(&link.current);
    app.manage(link);
    let listener = match TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))) {
        Ok(listener) => listener,
        Err(e) => return log::warn!("Keel's link: can't listen: {e}"),
    };
    let Ok(port) = listener.local_addr().map(|a| a.port()) else { return };
    let token = new_token();
    let file = LocalFile { port, token: token.clone() };
    let path = local_path(dir);
    if let Err(e) = crate::desktop::write_private(&path, serde_json::to_string(&file).unwrap_or_default()) {
        return log::warn!("Keel's link: can't write {}: {e}", path.display());
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("keel-local".into()).spawn(move || {
        let mut next = 0u64;
        for stream in listener.incoming().flatten() {
            next += 1;
            let (app, current, token, number) = (app.clone(), Arc::clone(&current), token.clone(), next);
            let _ = std::thread::Builder::new().name("keel-local-conn".into()).spawn(move || serve(app, stream, &token, current, number));
        }
    });
    if let Err(e) = spawned {
        log::warn!("Keel's link: can't start: {e}");
    }
}

fn serve<R: Runtime>(app: AppHandle<R>, stream: TcpStream, token: &str, current: Arc<Mutex<Option<(u64, TcpStream)>>>, number: u64) {
    let _ = stream.set_read_timeout(Some(HELLO_TIME));
    let Ok(mut writer) = stream.try_clone() else { return };
    // (the whole introduction within HELLO_TIME, however slowly it trickles in)
    let introduced = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Ok(watched) = stream.try_clone() {
        let introduced = Arc::clone(&introduced);
        std::thread::spawn(move || {
            std::thread::sleep(HELLO_TIME);
            if !introduced.load(std::sync::atomic::Ordering::Relaxed) {
                let _ = watched.shutdown(std::net::Shutdown::Both);
            }
        });
    }
    let mut reader = BufReader::new(stream);
    let hello = read_line(&mut reader).ok().flatten().and_then(|line| serde_json::from_str::<serde_json::Value>(&line).ok());
    let ok = hello.as_ref().is_some_and(|h| h["t"] == "hello" && h["token"].as_str().is_some_and(|t| constant_time_eq(t, token)));
    if !ok || write_line(&mut writer, r#"{"t":"welcome"}"#).is_err() {
        log::warn!("Keel's link: a connection didn't introduce itself as Keel");
        let _ = writer.shutdown(std::net::Shutdown::Both);
        return;
    }
    introduced.store(true, std::sync::atomic::Ordering::Relaxed);
    let _ = reader.get_ref().set_read_timeout(None);
    // (a newer Keel connection replaces an older one)
    if let Some((_, old)) = current.lock().unwrap().replace((number, writer)) {
        let _ = old.shutdown(std::net::Shutdown::Both);
    }
    log::info!("Keel's desktop app connected");
    let _ = app.emit("keel-local", LocalEvent { event: "connected", text: None });
    while let Ok(Some(line)) = read_line(&mut reader) {
        let _ = app.emit("keel-local", LocalEvent { event: "message", text: Some(line) });
    }
    let mut guard = current.lock().unwrap();
    if guard.as_ref().is_some_and(|(n, _)| *n == number) {
        *guard = None;
        drop(guard);
        log::info!("Keel's desktop app disconnected");
        let _ = app.emit("keel-local", LocalEvent { event: "closed", text: None });
    }
}

/// Sends a message to the connected Keel (an error if none is)
#[tauri::command(async)]
pub fn keel_local_send(link: State<'_, LocalLink>, text: String) -> Result<(), String> {
    let mut current = link.current.lock().unwrap();
    let (_, stream) = current.as_mut().ok_or("Keel isn't connected.")?;
    write_line(stream, &text).map_err(|e| format!("Can't reach Keel: {e}"))
}

/// Whether Keel is linked now (the window asks when it starts listening: Keel may have linked before)
#[tauri::command(async)]
pub fn keel_local_linked(link: State<'_, LocalLink>) -> bool {
    link.current.lock().unwrap().is_some()
}

/// Keel's side: a connection to a running app's link (`connect`), its messages to `events`
/// (`message` with the text, then `closed` once), until dropped.
#[derive(Debug)]
pub struct LocalClient {
    stream: Mutex<TcpStream>,
}

impl LocalClient {
    /// Connects to the app whose data folder is `dir` (an error if it isn't running with a link)
    pub fn connect(dir: &Path, events: Box<dyn Fn(LocalEvent) + Send>) -> Result<LocalClient, String> {
        let path = local_path(dir);
        let text = std::fs::read_to_string(&path).map_err(|e| format!("Can't read {}: {e}", path.display()))?;
        let file: LocalFile = serde_json::from_str(&text).map_err(|e| format!("{} is damaged: {e}", path.display()))?;
        let mut stream = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, file.port)), Duration::from_secs(1)).map_err(|e| format!("The app doesn't answer: {e}"))?;
        write_line(&mut stream, &serde_json::json!({ "t": "hello", "token": file.token }).to_string()).map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
        // (the app's welcome: else it isn't the app, e.g. an old file's port)
        let _ = stream.set_read_timeout(Some(HELLO_TIME));
        let welcome = read_line(&mut reader).ok().flatten().and_then(|line| serde_json::from_str::<serde_json::Value>(&line).ok());
        if welcome.as_ref().is_none_or(|w| w["t"] != "welcome") {
            return Err("The app didn't welcome Keel (an older version, or it just restarted).".into());
        }
        let _ = stream.set_read_timeout(None);
        std::thread::Builder::new()
            .name("keel-local-client".into())
            .spawn(move || {
                while let Ok(Some(line)) = read_line(&mut reader) {
                    events(LocalEvent { event: "message", text: Some(line) });
                }
                events(LocalEvent { event: "closed", text: None });
            })
            .map_err(|e| e.to_string())?;
        Ok(LocalClient { stream: Mutex::new(stream) })
    }

    pub fn send(&self, text: &str) -> Result<(), String> {
        write_line(&mut self.stream.lock().unwrap(), text).map_err(|e| format!("Can't reach the app: {e}"))
    }
}

impl Drop for LocalClient {
    fn drop(&mut self) {
        let _ = self.stream.lock().unwrap().shutdown(std::net::Shutdown::Both);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn lines_are_bounded_and_whole() {
        let mut ok = BufReader::new(&b"{\"a\":1}\nrest"[..]);
        assert_eq!(read_line(&mut ok).unwrap().as_deref(), Some("{\"a\":1}"));
        assert!(read_line(&mut ok).is_err());
        let long = vec![b'x'; MAX_LINE + 10];
        assert!(read_line(&mut BufReader::new(&long[..])).is_err());
        assert_eq!(read_line(&mut BufReader::new(&b""[..])).unwrap(), None);
    }

    /// The app's accept loop without Tauri: introduced connections echo, others are dropped
    fn fake_app(dir: &Path) -> String {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let token = new_token();
        let file = LocalFile { port: listener.local_addr().unwrap().port(), token: token.clone() };
        std::fs::write(local_path(dir), serde_json::to_string(&file).unwrap()).unwrap();
        let t = token.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut writer = stream.try_clone().unwrap();
                let mut reader = BufReader::new(stream);
                let hello: serde_json::Value = serde_json::from_str(&read_line(&mut reader).unwrap().unwrap()).unwrap();
                if hello["token"] != t.as_str() {
                    continue;
                }
                write_line(&mut writer, r#"{"t":"welcome"}"#).unwrap();
                while let Ok(Some(line)) = read_line(&mut reader) {
                    write_line(&mut writer, &format!("{{\"echo\":{line}}}")).unwrap();
                }
            }
        });
        token
    }

    #[test]
    fn keel_connects_with_the_token_and_messages_flow() {
        let dir = tempfile::tempdir().unwrap();
        fake_app(dir.path());
        let (tx, rx) = mpsc::channel();
        let client = LocalClient::connect(dir.path(), Box::new(move |e| tx.send(e).unwrap())).unwrap();
        client.send(r#"{"t":"connect","on":true}"#).unwrap();
        let got = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(got.text.as_deref(), Some(r#"{"echo":{"t":"connect","on":true}}"#));
        assert!(client.send("two\nlines").is_err());
    }

    #[test]
    fn no_file_or_no_app_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(LocalClient::connect(dir.path(), Box::new(|_| {})).is_err());
        // (a port nobody listens on any more: the app exited)
        let port = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap().local_addr().unwrap().port();
        std::fs::write(local_path(dir.path()), serde_json::to_string(&LocalFile { port, token: "t".into() }).unwrap()).unwrap();
        assert!(LocalClient::connect(dir.path(), Box::new(|_| {})).unwrap_err().contains("doesn't answer"));
    }

    #[test]
    fn a_wrong_token_gets_no_welcome() {
        let dir = tempfile::tempdir().unwrap();
        fake_app(dir.path());
        let mut file: LocalFile = serde_json::from_str(&std::fs::read_to_string(local_path(dir.path())).unwrap()).unwrap();
        file.token = "wrong".into();
        std::fs::write(local_path(dir.path()), serde_json::to_string(&file).unwrap()).unwrap();
        assert!(LocalClient::connect(dir.path(), Box::new(|_| {})).unwrap_err().contains("didn't welcome"));
    }
}
