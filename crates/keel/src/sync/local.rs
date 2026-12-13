//! The link between the apps running on a PC and Keel's desktop app there. Keel listens on
//! 127.0.0.1 (a port of the system's choosing) and writes `keel-link.json` (`{ "port", "token" }`,
//! readable by this user only) into its data folder; it writes that file's path into each app's
//! `keel-settings.json` (`keelLink`). A running app connects, and both prove they know the token
//! without sending it (HMAC-SHA256 over two random numbers, so a process that took Keel's old port
//! learns nothing): `{"t":"hello","identifier","nonce"}` from the app, `{"t":"challenge","nonce",
//! "proof"}` from Keel, `{"t":"auth","proof"}` from the app, then Keel's `{"t":"welcome"}`. Then
//! both send lines of JSON (the messages are the pages' own: keel/sync's DesktopSync). The app tries
//! again every few seconds while Keel isn't there; the window may start listening after it linked:
//! it asks `keel_local_linked` then.
//!
//! The app's side: `setup` at the start, event `keel-local` (`{ event: "connected" | "message" |
//! "closed", text? }`), commands `keel_local_send` and `keel_local_linked`. Keel's side: [`KeelServer`].

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Keel's link file, in its data folder
pub const LINK_FILE: &str = "keel-link.json";
/// Where an app finds Keel's link file: this field of its `keel-settings.json` (a path)
pub const LINK_SETTING: &str = "keelLink";
/// Keel's program (a path), which an app Keel syncs for starts when Keel isn't running
pub const PROGRAM_SETTING: &str = "keelProgram";
/// How long a connection has to introduce itself (and to be welcomed)
const HELLO_TIME: Duration = Duration::from_secs(5);
/// How often an app tries to reach Keel while it isn't linked
const RETRY: Duration = Duration::from_secs(5);
/// The longest line taken once linked (the sync's messages pass through: whole data sets)
const MAX_LINE: usize = 256 * 1024 * 1024;
/// The longest line of the introduction (before the other side proved anything)
const HELLO_LINE: usize = 4 * 1024;
/// Writing a line may take this long (a hung app or Keel mustn't block the other side for good)
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

pub fn link_path(keel_dir: &Path) -> PathBuf {
    keel_dir.join(LINK_FILE)
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct LinkFile {
    pub port: u16,
    pub token: String,
}

/// The app's side: what its window hears from Keel
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LocalEvent {
    /// "connected", "message" or "closed"
    pub event: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Keel's side: what its window hears from an app
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LinkEvent {
    pub identifier: String,
    /// Tells an app's connections apart (a closed one's late events don't count)
    pub link: u64,
    /// "connected", "message" or "closed"
    pub event: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("random bytes");
    crate::sync::state::hex(&bytes)
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// HMAC-SHA256 of `message` with `key`, hex
fn hmac(key: &str, message: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key.as_bytes()));
    } else {
        block[..key.len()].copy_from_slice(key.as_bytes());
    }
    let pad = |byte: u8| block.iter().map(|b| b ^ byte).collect::<Vec<u8>>();
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(message.as_bytes()).finalize();
    crate::sync::state::hex(&Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize())
}

/// What each side proves it knows the token with (`side`: "keel" or "app")
fn proof(token: &str, side: &str, app_nonce: &str, keel_nonce: &str, identifier: &str) -> String {
    hmac(token, &format!("keel-link-v1|{side}|{app_nonce}|{keel_nonce}|{identifier}"))
}

fn is_nonce(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A small JSON line of the introduction (None: not one)
fn read_intro<B: BufRead>(reader: &mut B) -> Option<serde_json::Value> {
    read_line_limited(reader, HELLO_LINE).ok().flatten().and_then(|line| serde_json::from_str(&line).ok())
}

/// An app's identifier as it introduces itself (e.g. "matze64x.discipline")
fn is_identifier(text: &str) -> bool {
    !text.is_empty() && text.len() <= 128 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
}

/// Reads one line (without its end), at most `MAX_LINE` bytes; None at the end of the stream
fn read_line<B: BufRead>(reader: &mut B) -> std::io::Result<Option<String>> {
    read_line_limited(reader, MAX_LINE)
}

fn read_line_limited<B: BufRead>(reader: &mut B, limit: usize) -> std::io::Result<Option<String>> {
    let mut line = Vec::new();
    let read = std::io::Read::take(&mut *reader, limit as u64 + 1).read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if line.last() != Some(&b'\n') {
        return Err(std::io::Error::other(if line.len() > limit { "line too long" } else { "connection ended mid-line" }));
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

/// Shuts a stream down if it isn't introduced within `HELLO_TIME` (however slowly it trickles in)
fn hello_deadline(stream: &TcpStream) -> Arc<AtomicBool> {
    let introduced = Arc::new(AtomicBool::new(false));
    if let Ok(watched) = stream.try_clone() {
        let introduced = Arc::clone(&introduced);
        std::thread::spawn(move || {
            std::thread::sleep(HELLO_TIME);
            if !introduced.load(Ordering::Relaxed) {
                let _ = watched.shutdown(std::net::Shutdown::Both);
            }
        });
    }
    introduced
}

// ------------------------------------------------------------------------------------- the app

/// The app's side, Tauri state: the connection to Keel, while linked
#[derive(Default)]
pub struct LocalLink {
    current: Arc<Mutex<Option<TcpStream>>>,
}

/// Connects to Keel by its link file and introduces this app; the stream and its reader once welcomed
fn connect_to_keel(link_file: &Path, identifier: &str) -> Result<(TcpStream, BufReader<TcpStream>), String> {
    let text = std::fs::read_to_string(link_file).map_err(|e| format!("Can't read {}: {e}", link_file.display()))?;
    let file: LinkFile = serde_json::from_str(&text).map_err(|e| format!("{} is damaged: {e}", link_file.display()))?;
    let mut stream = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, file.port)), Duration::from_secs(1)).map_err(|e| format!("Keel doesn't answer: {e}"))?;
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    // (the timeouts are set on the handle they're for: on Windows a cloned handle copies them at the
    // clone, and later changes to one don't reach the other)
    let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
    let _ = reader.get_ref().set_read_timeout(Some(HELLO_TIME));
    let nonce = new_token();
    write_line(&mut stream, &serde_json::json!({ "t": "hello", "identifier": identifier, "nonce": nonce }).to_string()).map_err(|e| e.to_string())?;
    // (Keel proves it knows the token: else it isn't Keel, e.g. another program on an old file's port)
    let not_keel = || "What answers on Keel's port isn't Keel (an older version, or Keel just restarted).".to_string();
    let challenge = read_intro(&mut reader).ok_or_else(not_keel)?;
    let keel_nonce = challenge["nonce"].as_str().filter(|n| is_nonce(n)).ok_or_else(not_keel)?.to_string();
    let shown = challenge["proof"].as_str().unwrap_or_default();
    if challenge["t"] != "challenge" || !constant_time_eq(shown, &proof(&file.token, "keel", &nonce, &keel_nonce, identifier)) {
        return Err(not_keel());
    }
    write_line(&mut stream, &serde_json::json!({ "t": "auth", "proof": proof(&file.token, "app", &nonce, &keel_nonce, identifier) }).to_string()).map_err(|e| e.to_string())?;
    if read_intro(&mut reader).is_none_or(|w| w["t"] != "welcome") {
        return Err("Keel didn't welcome this app.".into());
    }
    // (cleared on the reader's handle: on Windows, a 5 s timeout left there closed every quiet link)
    reader.get_ref().set_read_timeout(None).map_err(|e| e.to_string())?;
    Ok((stream, reader))
}

/// Where this app finds Keel's link file (its `keel-settings.json` says; None: Keel never saw it)
fn link_file_of(dir: &Path) -> Option<PathBuf> {
    let settings = crate::desktop::settings::read(dir).ok().flatten()?;
    settings.get(LINK_SETTING).and_then(serde_json::Value::as_str).map(PathBuf::from)
}

/// Keel's program, if Keel syncs for this app (`keelSyncs`) and said where it is: an app that
/// can't reach Keel starts it then (None: it doesn't sync for the app, or the program is gone)
fn keel_to_start(dir: &Path) -> Option<PathBuf> {
    let settings = crate::desktop::settings::read(dir).ok().flatten()?;
    if settings.get("keelSyncs").and_then(serde_json::Value::as_bool) != Some(true) {
        return None;
    }
    settings.get(PROGRAM_SETTING).and_then(serde_json::Value::as_str).map(PathBuf::from).filter(|p| p.is_file())
}

/// The app's side at the start: links to Keel whenever it runs, and passes its messages to the
/// window. Never fails: without Keel, the app runs on by itself.
pub fn setup<R: Runtime>(app: &AppHandle<R>, dir: &Path) {
    let link = LocalLink::default();
    let current = Arc::clone(&link.current);
    app.manage(link);
    let (app, dir) = (app.clone(), dir.to_path_buf());
    let identifier = app.config().identifier.clone();
    let spawned = std::thread::Builder::new().name("keel-local".into()).spawn(move || {
        let mut last_failure = String::new();
        // (Keel is started once at most, and only if it never linked: the user may quit it)
        let mut started_keel = false;
        let mut ever_linked = false;
        loop {
            let linked_now = match link_file_of(&dir) {
                Some(file) => match connect_to_keel(&file, &identifier) {
                    Ok((writer, reader)) => {
                        last_failure.clear();
                        ever_linked = true;
                        linked(&app, &current, writer, reader);
                        true
                    }
                    Err(e) => {
                        if e != last_failure {
                            log::info!("Keel's link: {e}");
                            last_failure = e;
                        }
                        false
                    }
                },
                None => false,
            };
            // (Keel syncs for this app but isn't running: it's started, hidden; its single instance
            // keeps a second one from running)
            if !linked_now
                && !started_keel
                && !ever_linked
                && let Some(program) = keel_to_start(&dir)
            {
                started_keel = true;
                match std::process::Command::new(&program).arg(crate::desktop::BACKGROUND_ARG).spawn() {
                    Ok(mut child) => {
                        log::info!("Keel's link: started Keel ({})", program.display());
                        // (reaped when it ends, also before this app does)
                        std::thread::spawn(move || child.wait());
                    }
                    Err(e) => log::warn!("Keel's link: can't start Keel ({}): {e}", program.display()),
                }
            }
            std::thread::sleep(RETRY);
        }
    });
    if let Err(e) = spawned {
        log::warn!("Keel's link: can't start: {e}");
    }
}

/// While linked: Keel's lines to the window, until the connection ends
fn linked<R: Runtime>(app: &AppHandle<R>, current: &Mutex<Option<TcpStream>>, writer: TcpStream, mut reader: BufReader<TcpStream>) {
    *current.lock().unwrap() = Some(writer);
    log::info!("linked to Keel's desktop app");
    let _ = app.emit("keel-local", LocalEvent { event: "connected", text: None });
    let ended = loop {
        match read_line(&mut reader) {
            Ok(Some(line)) => {
                let _ = app.emit("keel-local", LocalEvent { event: "message", text: Some(line) });
            }
            Ok(None) => break "Keel's desktop app closed the link".to_string(),
            Err(e) => break format!("Keel's link ended: {e}"),
        }
    };
    *current.lock().unwrap() = None;
    log::info!("{ended}");
    let _ = app.emit("keel-local", LocalEvent { event: "closed", text: None });
}

/// Sends a message to Keel (an error if it isn't linked)
#[tauri::command(async)]
pub fn keel_local_send(link: State<'_, LocalLink>, text: String) -> Result<(), String> {
    let mut current = link.current.lock().unwrap();
    let stream = current.as_mut().ok_or("Keel isn't linked.")?;
    write_line(stream, &text).map_err(|e| format!("Can't reach Keel: {e}"))
}

/// Whether Keel is linked now (the window asks when it starts listening: it may have linked before)
#[tauri::command(async)]
pub fn keel_local_linked(link: State<'_, LocalLink>) -> bool {
    link.current.lock().unwrap().is_some()
}

// ------------------------------------------------------------------------------------- Keel

/// The linked apps by identifier: the link's number and its stream (each with its own lock: a slow
/// app holds up only its own sends)
type Clients = Arc<Mutex<HashMap<String, (u64, Arc<Mutex<TcpStream>>)>>>;

/// Keel's side: listens for the apps on this PC (see the module's description), until dropped.
/// Events: an app linked, its messages, its link closed.
pub struct KeelServer {
    clients: Clients,
    /// Where the apps find it
    pub link_file: PathBuf,
    stopped: Arc<AtomicBool>,
    port: u16,
}

impl KeelServer {
    /// Listens, and writes the link file into `keel_dir` (Keel's data folder)
    pub fn start(keel_dir: &Path, events: Arc<dyn Fn(LinkEvent) + Send + Sync>) -> Result<KeelServer, String> {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).map_err(|e| format!("Can't listen for the apps: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let token = new_token();
        let link_file = link_path(keel_dir);
        crate::desktop::write_private(&link_file, serde_json::to_string(&LinkFile { port, token: token.clone() }).unwrap_or_default()).map_err(|e| format!("Can't write {}: {e}", link_file.display()))?;
        let clients: Clients = Arc::default();
        let stopped = Arc::new(AtomicBool::new(false));
        let (accepting, stop) = (Arc::clone(&clients), Arc::clone(&stopped));
        /// Connections at once that haven't proved anything yet (more wait for the system's queue)
        const MAX_INTRODUCING: usize = 8;
        let introducing = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        std::thread::Builder::new()
            .name("keel-link".into())
            .spawn(move || {
                let next = AtomicU64::new(1);
                loop {
                    let stream = match listener.accept() {
                        Ok((stream, _)) => stream,
                        // (e.g. out of file handles: not again at once)
                        Err(_) => {
                            std::thread::sleep(Duration::from_millis(200));
                            continue;
                        }
                    };
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    if introducing.load(Ordering::Relaxed) >= MAX_INTRODUCING {
                        continue;
                    }
                    introducing.fetch_add(1, Ordering::Relaxed);
                    let (clients, events, token, number, counter) = (Arc::clone(&accepting), Arc::clone(&events), token.clone(), next.fetch_add(1, Ordering::Relaxed), Arc::clone(&introducing));
                    let spawned = std::thread::Builder::new().name("keel-link-app".into()).spawn(move || serve_app(stream, &token, number, &clients, &*events, &counter));
                    if spawned.is_err() {
                        introducing.fetch_sub(1, Ordering::Relaxed);
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(KeelServer { clients, link_file, stopped, port })
    }

    /// Sends a message to a linked app (an error if it isn't linked)
    pub fn send(&self, identifier: &str, text: &str) -> Result<(), String> {
        let stream = self.clients.lock().unwrap().get(identifier).map(|(_, s)| Arc::clone(s)).ok_or("That app isn't linked.")?;
        let mut stream = stream.lock().unwrap();
        write_line(&mut stream, text).map_err(|e| format!("Can't reach the app: {e}"))
    }

    /// The number of an app's link (None: it isn't linked)
    pub fn link_of(&self, identifier: &str) -> Option<u64> {
        self.clients.lock().unwrap().get(identifier).map(|(n, _)| *n)
    }

    /// The apps linked now
    pub fn linked(&self) -> Vec<String> {
        self.clients.lock().unwrap().keys().cloned().collect()
    }
}

impl Drop for KeelServer {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        for (_, (_, stream)) in self.clients.lock().unwrap().drain() {
            let _ = stream.lock().unwrap().shutdown(std::net::Shutdown::Both);
        }
        // (the apps stop trying a port that may be someone else's soon)
        let _ = std::fs::remove_file(&self.link_file);
        // (wakes the accept loop, which then sees it's stopped)
        let _ = TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, self.port)));
    }
}

/// The app's introduction: its identifier once it proved it knows the token
fn introduce(writer: &mut TcpStream, reader: &mut BufReader<TcpStream>, token: &str) -> Option<String> {
    let hello = read_intro(reader)?;
    let identifier = hello["identifier"].as_str().filter(|i| is_identifier(i))?.to_string();
    let app_nonce = hello["nonce"].as_str().filter(|n| is_nonce(n))?.to_string();
    if hello["t"] != "hello" {
        return None;
    }
    let nonce = new_token();
    write_line(writer, &serde_json::json!({ "t": "challenge", "nonce": nonce, "proof": proof(token, "keel", &app_nonce, &nonce, &identifier) }).to_string()).ok()?;
    let auth = read_intro(reader)?;
    let shown = auth["proof"].as_str().unwrap_or_default();
    (auth["t"] == "auth" && constant_time_eq(shown, &proof(token, "app", &app_nonce, &nonce, &identifier))).then_some(identifier)
}

fn serve_app(stream: TcpStream, token: &str, number: u64, clients: &Clients, events: &(dyn Fn(LinkEvent) + Send + Sync), introducing: &std::sync::atomic::AtomicUsize) {
    let introduced = hello_deadline(&stream);
    let Ok(mut writer) = stream.try_clone() else {
        introducing.fetch_sub(1, Ordering::Relaxed);
        return;
    };
    // (on the handle that writes: on Windows a cloned handle doesn't share later timeouts)
    let _ = writer.set_write_timeout(Some(WRITE_TIMEOUT));
    let mut reader = BufReader::new(stream);
    // (as well as `hello_deadline`: on Windows a shutdown through another handle doesn't end a read)
    let _ = reader.get_ref().set_read_timeout(Some(HELLO_TIME));
    let identifier = introduce(&mut writer, &mut reader, token);
    introducing.fetch_sub(1, Ordering::Relaxed);
    let Some(identifier) = identifier else {
        log::warn!("Keel's link: a connection didn't prove it's one of the apps");
        let _ = writer.shutdown(std::net::Shutdown::Both);
        return;
    };
    if write_line(&mut writer, r#"{"t":"welcome"}"#).is_err() {
        return;
    }
    introduced.store(true, Ordering::Relaxed);
    if reader.get_ref().set_read_timeout(None).is_err() {
        return;
    }
    // (a newer connection of the app replaces an older one, e.g. after the app restarted)
    if let Some((_, old)) = clients.lock().unwrap().insert(identifier.clone(), (number, Arc::new(Mutex::new(writer)))) {
        let _ = old.lock().unwrap().shutdown(std::net::Shutdown::Both);
    }
    log::info!("{identifier} linked to Keel");
    events(LinkEvent { identifier: identifier.clone(), link: number, event: "connected", text: None });
    loop {
        match read_line(&mut reader) {
            Ok(Some(line)) => events(LinkEvent { identifier: identifier.clone(), link: number, event: "message", text: Some(line) }),
            Ok(None) => break,
            Err(e) => {
                log::info!("{identifier}'s link: {e}");
                break;
            }
        }
    }
    let mut guard = clients.lock().unwrap();
    if guard.get(&identifier).is_some_and(|(n, _)| *n == number) {
        guard.remove(&identifier);
    }
    drop(guard);
    log::info!("{identifier}'s link to Keel closed");
    events(LinkEvent { identifier, link: number, event: "closed", text: None });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn lines_are_whole() {
        let mut ok = BufReader::new(&b"{\"a\":1}\nrest"[..]);
        assert_eq!(read_line(&mut ok).unwrap().as_deref(), Some("{\"a\":1}"));
        assert!(read_line(&mut ok).is_err());
        assert_eq!(read_line(&mut BufReader::new(&b""[..])).unwrap(), None);
        assert!(is_identifier("matze64x.discipline") && !is_identifier("") && !is_identifier("a b"));
    }

    fn server() -> (tempfile::TempDir, KeelServer, mpsc::Receiver<LinkEvent>) {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let server = KeelServer::start(dir.path(), Arc::new(move |e| tx.lock().unwrap().send(e).unwrap())).unwrap();
        (dir, server, rx)
    }

    #[test]
    fn an_app_links_with_the_token_and_messages_flow_both_ways() {
        let (_dir, server, events) = server();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&server.link_file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let (mut app, mut from_keel) = connect_to_keel(&server.link_file, "matze64x.discipline").unwrap();
        let linked = events.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((linked.identifier.as_str(), linked.event), ("matze64x.discipline", "connected"));
        assert_eq!(server.linked(), ["matze64x.discipline"]);
        write_line(&mut app, r#"{"t":"status"}"#).unwrap();
        assert_eq!(events.recv_timeout(Duration::from_secs(5)).unwrap().text.as_deref(), Some(r#"{"t":"status"}"#));
        server.send("matze64x.discipline", r#"{"t":"connect","on":true}"#).unwrap();
        assert_eq!(read_line(&mut from_keel).unwrap().as_deref(), Some(r#"{"t":"connect","on":true}"#));
        assert!(server.send("matze64x.discipline", "two\nlines").is_err());
        assert!(server.send("other.app", "{}").is_err());
        // a newer connection of the app replaces the older one
        let (_again, _) = connect_to_keel(&server.link_file, "matze64x.discipline").unwrap();
        assert_eq!(read_line(&mut from_keel).unwrap(), None, "the old one is closed");
        // (the app then lets go of it; on Windows Keel's read of it ends only then)
        drop((app, from_keel));
        let mut seen: Vec<&'static str> = (0..2).map(|_| events.recv_timeout(Duration::from_secs(5)).unwrap().event).collect();
        seen.sort();
        assert_eq!(seen, ["closed", "connected"]);
    }

    #[test]
    fn a_quiet_link_has_no_read_timeout_left() {
        let (_dir, server, _events) = server();
        let (_app, from_keel) = connect_to_keel(&server.link_file, "a.b").unwrap();
        // (the reader's own handle: on Windows a clone doesn't see the timeout cleared on the other)
        assert_eq!(from_keel.get_ref().read_timeout().unwrap(), None);
    }

    #[test]
    fn a_link_stays_up_while_quiet_longer_than_the_introduction_may_take() {
        let (_dir, server, events) = server();
        let (mut app, mut from_keel) = connect_to_keel(&server.link_file, "a.b").unwrap();
        assert_eq!(events.recv_timeout(Duration::from_secs(5)).unwrap().event, "connected");
        std::thread::sleep(HELLO_TIME + Duration::from_secs(1));
        server.send("a.b", "{}").unwrap();
        assert_eq!(read_line(&mut from_keel).unwrap().as_deref(), Some("{}"));
        write_line(&mut app, "{}").unwrap();
        assert_eq!(events.recv_timeout(Duration::from_secs(5)).unwrap().event, "message");
    }

    #[test]
    fn no_file_no_keel_or_a_wrong_token_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(connect_to_keel(&link_path(dir.path()), "a.b").is_err());
        // (a port nobody listens on any more: Keel exited)
        let port = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap().local_addr().unwrap().port();
        std::fs::write(link_path(dir.path()), serde_json::to_string(&LinkFile { port, token: "t".into() }).unwrap()).unwrap();
        assert!(connect_to_keel(&link_path(dir.path()), "a.b").unwrap_err().contains("doesn't answer"));
        let (keel_dir, _server, _events) = server();
        let mut file: LinkFile = serde_json::from_str(&std::fs::read_to_string(link_path(keel_dir.path())).unwrap()).unwrap();
        file.token = "wrong".into();
        std::fs::write(link_path(dir.path()), serde_json::to_string(&file).unwrap()).unwrap();
        assert!(connect_to_keel(&link_path(dir.path()), "a.b").unwrap_err().contains("isn't Keel"));
    }

    #[test]
    fn a_program_on_keels_old_port_learns_nothing_and_gets_nowhere() {
        // (it answers what an old Keel did: a welcome, without proving anything)
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(link_path(dir.path()), serde_json::to_string(&LinkFile { port: listener.local_addr().unwrap().port(), token: "secret-token".into() }).unwrap()).unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut writer = stream.try_clone().unwrap();
            let hello = read_line(&mut BufReader::new(stream)).unwrap().unwrap();
            write_line(&mut writer, r#"{"t":"welcome"}"#).unwrap();
            tx.send(hello).unwrap();
        });
        assert!(connect_to_keel(&link_path(dir.path()), "a.b").unwrap_err().contains("isn't Keel"));
        assert!(!rx.recv().unwrap().contains("secret-token"), "the token never goes on the wire");
    }

    #[test]
    fn keel_refuses_an_app_that_cant_prove_the_token() {
        let (_dir, server, events) = server();
        let port: LinkFile = serde_json::from_str(&std::fs::read_to_string(&server.link_file).unwrap()).unwrap();
        let mut stream = TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port.port))).unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        write_line(&mut stream, &serde_json::json!({ "t": "hello", "identifier": "a.b", "nonce": "ab".repeat(32) }).to_string()).unwrap();
        assert_eq!(read_intro(&mut reader).unwrap()["t"], "challenge");
        write_line(&mut stream, &serde_json::json!({ "t": "auth", "proof": "00".repeat(32) }).to_string()).unwrap();
        assert_eq!(read_line(&mut reader).ok().flatten(), None, "closed without a welcome");
        assert!(events.try_recv().is_err());
        // (and an oversized introduction is refused right away)
        let mut big = TcpStream::connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port.port))).unwrap();
        let _ = write_line(&mut big, &"x".repeat(HELLO_LINE + 10));
        assert_eq!(read_line(&mut BufReader::new(big)).ok().flatten(), None);
    }

    #[test]
    fn hmac_matches_the_standard() {
        // RFC 4231, test case 2
        assert_eq!(hmac("Jefe", "what do ya want for nothing?"), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn the_link_file_goes_with_keel() {
        let (_dir, server, _events) = server();
        let file = server.link_file.clone();
        assert!(file.exists());
        drop(server);
        assert!(!file.exists());
    }

    #[test]
    fn an_app_starts_keel_only_if_keel_syncs_for_it_and_its_program_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("keel");
        std::fs::write(&program, b"").unwrap();
        let settings = |pairs: serde_json::Value| crate::desktop::settings::write(dir.path(), pairs.as_object().unwrap()).unwrap();
        settings(serde_json::json!({ PROGRAM_SETTING: program }));
        assert_eq!(keel_to_start(dir.path()), None, "Keel doesn't sync for it");
        settings(serde_json::json!({ PROGRAM_SETTING: program, "keelSyncs": true }));
        assert_eq!(keel_to_start(dir.path()), Some(program.clone()));
        settings(serde_json::json!({ PROGRAM_SETTING: dir.path().join("gone"), "keelSyncs": true }));
        assert_eq!(keel_to_start(dir.path()), None, "uninstalled");
    }

    #[test]
    fn an_app_finds_keel_through_its_settings() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(link_file_of(dir.path()), None);
        let mut settings = serde_json::Map::new();
        settings.insert(LINK_SETTING.into(), "/home/me/.local/share/keel/keel-link.json".into());
        crate::desktop::settings::write(dir.path(), &settings).unwrap();
        assert_eq!(link_file_of(dir.path()), Some(PathBuf::from("/home/me/.local/share/keel/keel-link.json")));
    }
}
