//! The desktop app's endpoint for phones: WebRTC data channels without a signaling server.
//!
//! The PC is an ICE-lite, DTLS-server endpoint on a fixed UDP port with fixed ICE credentials and a
//! fixed certificate, all announced once in the pairing QR code. A phone builds the PC's side of the
//! WebRTC handshake from that and connects; it checks the PC's certificate fingerprint (DTLS), so
//! nobody else on the network can pose as the PC. The PC accepts any phone certificate and instead
//! authenticates the phone over the encrypted channel: with the one-time pairing secret from the QR
//! code (then it hands the phone a long-term token), or later with that token (stored only as a hash).
//!
//! Each connection attempt gets its own `Rtc` (one per remote ICE ufrag, learned from the phone's
//! first STUN request: an ICE-lite endpoint never sends checks, so it needs no remote password).
//! The endpoint serves one UDP socket per address of this PC (home network, Tailscale: see
//! `net.rs`), all on the same port, and tells a phone these addresses once it proved who it is, so
//! the phone tries them all next time. Nothing goes through STUN/TURN servers. A paired phone is
//! served from any address (its token decides); pairing and asking only from the home network or
//! Tailscale.
//! After authentication, messages pass between the phone and the app's window (framed, see
//! `framing.rs`); the sync itself happens in the window.

use std::collections::{HashMap, VecDeque};
use std::io::ErrorKind;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use str0m::channel::{ChannelConfig, ChannelId};
use str0m::config::DtlsCert;
use str0m::crypto::Fingerprint;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event as RtcEvent, IceConnectionState, IceCreds, Input, Output, Rtc, RtcConfig};

use super::framing::{split, Reassembler};
use super::net::{is_nearby, now_seconds};
use super::state::{constant_time_eq, random_hex, sha256_hex, BlockedDevice, Phone, SyncState};
use super::Answer;

/// Connections served at once (more are ignored until one ends)
const MAX_SESSIONS: usize = 16;
/// Of those, the ones not authenticated yet (so strangers can't crowd out paired phones)
const MAX_PENDING: usize = 8;
/// A phone's ICE ufrag whose session ended isn't served again for this long: the browser's checks
/// would revive the ICE side alone, without DTLS, and the phone would think it's still connected
/// (it reconnects with a new ufrag instead)
const ENDED_UFRAG_TIME: Duration = Duration::from_secs(120);

/// Connection numbers, unique for the whole run of the app (the endpoint restarts when the address
/// changes, and the window may still send to an old connection's number)
static NEXT_CONN: AtomicU64 = AtomicU64::new(1);

/// A new connection number (phones and PCs share them)
pub(crate) fn next_conn() -> u64 {
    NEXT_CONN.fetch_add(1, Ordering::Relaxed)
}
/// A phone must prove who it is within this time
const AUTH_TIMEOUT: Duration = Duration::from_secs(15);
/// The first message (the proof) is small
const AUTH_MESSAGE_LIMIT: usize = 4 * 1024;
/// Later messages carry the whole data (about 5 MB at 20 000 transactions)
const MESSAGE_LIMIT: usize = 256 * 1024 * 1024;
/// How long a refused phone gets to receive the reason before the connection closes
const LINGER: Duration = Duration::from_secs(2);
/// The longest wait with nothing due (for the coarse timeouts: a phone proving itself, asking).
/// Packets and commands wake it at once; a session's own timers when they're due.
const IDLE_WAKE: Duration = Duration::from_secs(1);
/// How long a socket's reader blocks before it looks whether to stop (a fallback: stopping wakes
/// it at once, `wake_readers`)
const READ_WAKE: Duration = Duration::from_secs(1);
/// At most this many packets and commands are handled before the sessions' timers get their turn
/// (a flood of packets mustn't hold them up)
const WAKES_PER_TURN: usize = 32;
/// A pause after a socket error, so a failing socket doesn't spin
const ERROR_PAUSE: Duration = Duration::from_millis(50);

/// Something for the app's window
#[derive(Debug, Clone, PartialEq)]
pub enum EndpointEvent {
    /// A phone proved who it is; messages can flow
    Connected { conn: u64, phone_id: String, phone_name: String },
    Message { conn: u64, text: String },
    Closed { conn: u64 },
    /// A new phone was paired (it's stored already)
    Paired { phone_id: String, phone_name: String },
    /// A phone that was handed this PC (it has its address and key, no token) asks to sync: the
    /// user accepts (`Command::Answer`) once the phone shows the same code. Since 2026-12-11.
    /// `same_name`: a paired phone has that name (the asking one may pose as it: compare carefully)
    /// `replaces`: the name of a phone paired under that id (accepting gives the asking one its
    /// pairing; its name may be made up, the stored one isn't)
    Asked { conn: u64, phone_id: String, phone_name: String, code: String, same_name: bool, replaces: Option<String> },
    /// That phone stopped asking, or was answered (its popup closes)
    AskEnded { conn: u64 },
}

#[derive(Debug)]
pub enum Command {
    Send { conn: u64, text: String },
    Close { conn: u64 },
    /// Accept a pairing with this secret until the given time (None: stop accepting)
    Pairing(Option<(String, Instant)>),
    /// Forgets a phone: closes its connections (the state was updated already)
    Forget { phone_id: String },
    /// The user's answer to a phone asking (`EndpointEvent::Asked` with this code)
    Answer { conn: u64, code: String, answer: Answer },
    /// The phones connected now (number, id, name), sent to the given channel
    Connections(std::sync::mpsc::Sender<Vec<(u64, String, String)>>),
    Stop,
}

/// How long the user has to answer a phone asking to sync
const ASK_TIME: Duration = Duration::from_secs(120);
/// The least time between two phones asking (asking needs no open dialog)
const ASK_INTERVAL: Duration = if cfg!(test) { Duration::from_millis(200) } else { Duration::from_secs(30) };
/// An address whose asking was ignored, or that gave up asking, isn't heard again for this long
const ASK_COOLDOWN: Duration = if cfg!(test) { Duration::from_secs(1) } else { Duration::from_secs(600) };

/// The code a phone asking to sync and the PC both show: from both ids, the PC's key and two
/// numbers, each committed to before the other is known (as the PCs' pairing code)
pub fn ask_code(channel_label: &str, phone_id: &str, pc: (&str, &str), phone_nonce: &str, pc_nonce: &str) -> String {
    let (pc_id, pc_fingerprint) = pc;
    let hash = sha256_hex(&format!("{channel_label}-ask-v1|{phone_id}|{pc_id}|{pc_fingerprint}|{phone_nonce}|{pc_nonce}"));
    let n = u32::from_str_radix(&hash[..8], 16).expect("hex") % 1_000_000;
    format!("{:03} {:03}", n / 1000, n % 1000)
}

fn is_nonce(nonce: &str) -> bool {
    nonce.len() == 64 && nonce.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// A phone asking to sync, in its session
enum Asking {
    /// This PC committed to its number; the phone's comes next
    Committed { phone_id: String, name: String, nonce: String },
    /// Both showed the code (at `at`); the user decides
    Shown { phone_id: String, name: String, code: String, at: Instant },
}

/// Saves the sync state (after a phone was paired or renamed)
pub type SaveState = Box<dyn Fn(&SyncState) -> std::io::Result<()> + Send>;

pub struct EndpointConfig {
    /// The data channel's label (`Config::channel_label`)
    pub channel_label: &'static str,
    pub cert: DtlsCert,
    pub ice: IceCreds,
    pub device_id: String,
    /// Read when a phone connects (the name can change)
    pub state: Arc<Mutex<SyncState>>,
    pub save: SaveState,
    /// A phone may ask to sync here (the app's window answers it); false where nobody would answer
    /// (Keel's desktop app standing in for a closed app)
    pub answers_asks: Arc<AtomicBool>,
}

/// The USERNAME of a STUN binding request ("receiver:sender" ufrags), if the packet is one
pub fn stun_usernames(packet: &[u8]) -> Option<(String, String)> {
    // STUN: first two bits 0, magic cookie at 4..8, class/method "binding request" (0x0001)
    if packet.len() < 20 || packet[0] & 0xC0 != 0 || packet[4..8] != [0x21, 0x12, 0xA4, 0x42] || packet[0..2] != [0x00, 0x01] {
        return None;
    }
    let mut at = 20;
    while at + 4 <= packet.len() {
        let kind = u16::from_be_bytes([packet[at], packet[at + 1]]);
        let len = u16::from_be_bytes([packet[at + 2], packet[at + 3]]) as usize;
        let value = packet.get(at + 4..at + 4 + len)?;
        if kind == 0x0006 {
            let (ours, theirs) = std::str::from_utf8(value).ok()?.split_once(':')?;
            return Some((ours.to_string(), theirs.to_string()));
        }
        at += 4 + len.div_ceil(4) * 4;
    }
    None
}

/// The phone's first message: pairing (with the QR code's secret) or a later connection (token)
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Hello {
    /// `known`: what the phone knows about its paired PCs (`net::KnownEntry`; since 2026-12-16)
    Pair { secret: String, id: String, name: String, #[serde(default)] known: serde_json::Value },
    Auth { id: String, token: String, name: String, #[serde(default)] known: serde_json::Value },
    /// A phone that has this PC's address and key but no token asks to sync (since 2026-12-11)
    Ask { id: String, name: String },
}

#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Reply<'a> {
    /// `addresses`: where the phone can reach this PC ("ip:port", home network and Tailscale; since 2026-12-13)
    /// `via`: this PC's address the phone reached it at (since 2026-12-14; a browser may not say which
    /// address it took)
    Ok {
        id: &'a str,
        name: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        addresses: Vec<String>,
        via: String,
        /// How this PC wants to be reached (`net::Reach`, set in Keel's desktop app; since 2026-12-15)
        #[serde(skip_serializing_if = "Option::is_none")]
        reach: Option<super::net::Reach>,
        /// What this PC knows about its paired PCs (`net::KnownEntry`; since 2026-12-16)
        #[serde(skip_serializing_if = "Vec::is_empty")]
        known: Vec<super::net::KnownEntry>,
    },
    /// `refusal`: why, for a phone that asked ("refused" by the user, "removed" earlier, "busy")
    Denied { reason: &'a str, #[serde(skip_serializing_if = "Option::is_none")] refusal: Option<&'a str> },
    /// To a phone asking: this PC's number, committed to (its hash)
    Ask { id: &'a str, name: &'a str, commit: String },
    /// Then the number itself, once the phone sent its own
    Reveal { nonce: String },
}

/// What a phone knows about the PCs paired here (`known`): merged and saved (not saving it is
/// harmless: the phone tells it again)
fn learn_known(state: &mut SyncState, known: &serde_json::Value, save: &SaveState) {
    let mut next = state.clone();
    if next.merge_known(known, "", now_seconds(), |_| None) && save(&next).is_ok() {
        *state = next;
    }
}

fn valid_phone_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn clean_name(name: &str) -> String {
    let name: String = name.chars().filter(|c| !c.is_control()).take(64).collect();
    if name.trim().is_empty() { "Phone".into() } else { name.trim().to_string() }
}

struct Session {
    conn: u64,
    rtc: Rtc,
    cid: ChannelId,
    remote_ufrag: String,
    started: Instant,
    next_timeout: Instant,
    /// The phone, once it proved who it is
    phone: Option<String>,
    /// Its name then
    phone_name: Option<String>,
    reassembler: Reassembler,
    outbox: VecDeque<String>,
    /// Refused: closes at this time (after the reason went out); no more messages are read
    close_at: Option<Instant>,
    dead: bool,
    /// Why it ended (for the log)
    why: Option<&'static str>,
    /// Where the phone's first packet came from (for the log)
    source: SocketAddr,
    /// This PC's address its latest data packet (not STUN) arrived at: the one the connection is over
    via: SocketAddr,
    /// It asks to sync (not authenticated yet)
    asking: Option<Asking>,
}

impl Session {
    /// Ends the session (removed by `reap`); the first reason counts
    fn end(&mut self, why: &'static str) {
        if !self.dead {
            self.dead = true;
            self.why = Some(why);
        }
    }
}

/// A packet that arrived on one of the endpoint's sockets
struct Packet {
    data: Vec<u8>,
    source: SocketAddr,
    destination: SocketAddr,
}

/// What wakes the endpoint's loop: a packet from a socket's reader, or a command from the app
enum Wake {
    Packet(Packet),
    Command(Command),
    /// The app's command channel closed
    CommandsGone,
}

pub struct Endpoint {
    /// One per address of this PC, each with its address
    sockets: Vec<(UdpSocket, SocketAddr)>,
    config: EndpointConfig,
    sessions: Vec<Session>,
    /// ICE ufrags of ended sessions, and when they ended
    ended: VecDeque<(String, Instant)>,
    pairing: Option<(String, Instant)>,
    events: Box<dyn Fn(EndpointEvent) + Send>,
    /// Per address: how its last connection that didn't get through ended (logged only when it
    /// changes: a refused phone tries again every 10 s); forgotten once one gets through
    failed: HashMap<IpAddr, String>,
    /// Addresses that asked and were ignored, or gave up: not heard again until then
    ask_cooldown: HashMap<IpAddr, Instant>,
    /// Phones whose asking was ignored: not heard again until then
    ask_cooldown_ids: HashMap<String, Instant>,
    /// When a phone last asked
    last_ask: Option<Instant>,
}

impl Endpoint {
    /// Serves phones on these sockets (one per address of this PC)
    pub fn new(sockets: Vec<UdpSocket>, config: EndpointConfig, events: Box<dyn Fn(EndpointEvent) + Send>) -> std::io::Result<Self> {
        if sockets.is_empty() {
            return Err(std::io::Error::other("no address to serve on"));
        }
        let sockets = sockets.into_iter().map(|s| Ok((s.local_addr()?, s))).map(|r: std::io::Result<_>| r.map(|(a, s)| (s, a))).collect::<std::io::Result<Vec<_>>>()?;
        Ok(Endpoint { sockets, config, sessions: Vec::new(), ended: VecDeque::new(), pairing: None, events, failed: HashMap::new(), ask_cooldown: HashMap::new(), ask_cooldown_ids: HashMap::new(), last_ask: None })
    }

    /// The addresses it serves on ("ip:port"), as told to phones: not the ones the user removed
    /// (`net::Reach`), which the phones are to forget
    pub fn addresses(&self) -> Vec<String> {
        let removed = self.config.state.lock().unwrap().reach.as_ref().map(|r| r.removed.clone()).unwrap_or_default();
        self.sockets.iter().filter(|(_, a)| !removed.contains(&a.ip().to_string())).map(|(_, a)| a.to_string()).collect()
    }

    /// Reads each socket in a thread of its own, into one channel (until `stop`; then join the
    /// threads, so the sockets are closed when `run` returns: the port is bound again right after)
    fn read_sockets(&self, stop: &Arc<AtomicBool>, tx: &Sender<Wake>) -> Vec<std::thread::JoinHandle<()>> {
        let mut readers = Vec::new();
        for (socket, local) in &self.sockets {
            let Ok(socket) = socket.try_clone() else {
                log::warn!("sync socket {local}: can't read it");
                continue;
            };
            let (tx, stop, destination) = (tx.clone(), Arc::clone(stop), *local);
            let _ = socket.set_read_timeout(Some(READ_WAKE));
            let spawned = std::thread::Builder::new().name("keel-sync-socket".into()).spawn(move || {
                let mut buf = vec![0u8; 2048];
                while !stop.load(Ordering::Relaxed) {
                    match socket.recv_from(&mut buf) {
                        // (`wake_readers`)
                        Ok(_) if stop.load(Ordering::Relaxed) => return,
                        Ok((n, source)) => {
                            if tx.send(Wake::Packet(Packet { data: buf[..n].to_vec(), source, destination })).is_err() {
                                return;
                            }
                        }
                        Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {}
                        // e.g. ICMP "port unreachable" from an earlier send, reported on Windows
                        Err(e) if e.kind() == ErrorKind::ConnectionReset => {}
                        Err(e) => {
                            log::warn!("sync socket {destination}: {e}");
                            std::thread::sleep(ERROR_PAUSE);
                        }
                    }
                }
            });
            match spawned {
                Ok(reader) => readers.push(reader),
                Err(e) => log::warn!("sync socket {local}: {e}"),
            }
        }
        readers
    }

    /// Wakes the socket readers blocked in `recv_from` (after `stop` is set): a datagram to each
    /// socket (if it doesn't arrive, they see `stop` within `READ_WAKE`)
    fn wake_readers(&self) {
        let any = |a: &SocketAddr| if a.is_ipv4() { SocketAddr::from(([0, 0, 0, 0], 0)) } else { SocketAddr::from(([0u16; 8], 0)) };
        for (_, local) in &self.sockets {
            if let Ok(socket) = UdpSocket::bind(any(local)) {
                let _ = socket.send_to(&[], local);
            }
        }
    }

    /// Serves until `Command::Stop` or the command channel closes.
    pub fn run(mut self, commands: Receiver<Command>) {
        /// Stops the socket readers when `run` ends, also by a panic (they'd keep the port)
        struct StopReaders(Arc<AtomicBool>);
        impl Drop for StopReaders {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }
        let stop = Arc::new(AtomicBool::new(false));
        let _stop_readers = StopReaders(Arc::clone(&stop));
        let (tx, wakes) = std::sync::mpsc::channel();
        let readers = self.read_sockets(&stop, &tx);
        // (the commands wake the loop too: passed on by a thread that blocks on them; it ends with
        // the app's sender, or at its next command once this loop is gone)
        let forward = tx.clone();
        let forwarding = std::thread::Builder::new().name("keel-sync-commands".into()).spawn(move || {
            for command in commands {
                if forward.send(Wake::Command(command)).is_err() {
                    return;
                }
            }
            let _ = forward.send(Wake::CommandsGone);
        });
        drop(tx);
        // (without it no Stop would come: the endpoint doesn't run at all)
        let mut next = match forwarding {
            Ok(_) => None,
            Err(e) => {
                log::warn!("sync endpoint: can't start ({e})");
                Some(Wake::CommandsGone)
            }
        };
        loop {
            // (what's there already, before the sessions are driven: a few at a time)
            let mut handled = 0;
            while handled < WAKES_PER_TURN
                && let Some(wake) = next.take().or_else(|| wakes.try_recv().ok())
            {
                handled += 1;
                match wake {
                    Wake::Command(Command::Stop) | Wake::CommandsGone => {
                        self.close_all();
                        stop.store(true, Ordering::Relaxed);
                        self.wake_readers();
                        drop(wakes);
                        for reader in readers {
                            let _ = reader.join();
                        }
                        return;
                    }
                    Wake::Command(command) => self.command(command),
                    Wake::Packet(packet) => self.receive(&packet.data, packet.source, packet.destination),
                }
            }
            let now = Instant::now();
            for i in 0..self.sessions.len() {
                let s = &mut self.sessions[i];
                if s.next_timeout <= now {
                    let _ = s.rtc.handle_input(Input::Timeout(now));
                }
                match &s.asking {
                    Some(Asking::Shown { at, .. }) if s.phone.is_none() && now.duration_since(*at) > ASK_TIME => s.end("the phone's asking wasn't answered in time"),
                    Some(Asking::Shown { .. }) => {}
                    _ if s.phone.is_none() && now.duration_since(s.started) > AUTH_TIMEOUT => s.end("the phone didn't prove who it is in time"),
                    _ => {}
                }
                if s.close_at.is_some_and(|t| t <= now) {
                    s.end("refused");
                }
                self.drive(i);
            }
            self.reap();

            // (until something comes or a session's next timer is due)
            let due = self.sessions.iter().flat_map(|s| [Some(s.next_timeout), s.close_at]).flatten().min();
            let wait = due.map_or(IDLE_WAKE, |t| t.saturating_duration_since(Instant::now()).clamp(Duration::from_millis(1), IDLE_WAKE));
            match wakes.recv_timeout(wait) {
                Ok(wake) => next = Some(wake),
                Err(RecvTimeoutError::Timeout) => {}
                // (the command thread ended without a word: as if the app stopped it)
                Err(RecvTimeoutError::Disconnected) => next = Some(Wake::CommandsGone),
            }
        }
    }

    /// Sends from the socket of the session's local address
    fn transmit(&self, source: SocketAddr, destination: SocketAddr, contents: &[u8]) {
        if let Some((socket, _)) = self.sockets.iter().find(|(_, a)| *a == source).or(self.sockets.first()) {
            let _ = socket.send_to(contents, destination);
        }
    }

    fn command(&mut self, command: Command) {
        match command {
            Command::Send { conn, text } => {
                if let Some(i) = self.sessions.iter().position(|s| s.conn == conn && s.phone.is_some() && !s.dead) {
                    self.sessions[i].outbox.extend(split(&text));
                    self.drive(i);
                }
            }
            Command::Close { conn } => {
                if let Some(s) = self.sessions.iter_mut().find(|s| s.conn == conn) {
                    s.end("closed by the window");
                }
                self.reap();
            }
            Command::Pairing(pairing) => self.pairing = pairing,
            Command::Forget { phone_id } => {
                for s in &mut self.sessions {
                    if s.phone.as_deref() == Some(&phone_id) {
                        s.end("the phone was removed");
                    }
                }
                self.reap();
            }
            Command::Answer { conn, code, answer } => self.answer(conn, &code, answer),
            Command::Connections(reply) => {
                let list = self.sessions.iter().filter(|s| !s.dead).filter_map(|s| Some((s.conn, s.phone.clone()?, s.phone_name.clone().unwrap_or_default()))).collect();
                let _ = reply.send(list);
            }
            Command::Stop => unreachable!("handled in run"),
        }
    }

    /// A packet from `source`, arrived at this PC's `destination` (from any address: what a phone
    /// may do is decided by who it proves to be, see `hello`)
    fn receive(&mut self, packet: &[u8], source: SocketAddr, destination: SocketAddr) {
        let now = Instant::now();
        // STUN requests are routed by the phone's ufrag: all sessions share our credentials
        let stun = stun_usernames(packet);
        let is_stun = stun.is_some();
        let index = if let Some((ours, theirs)) = stun {
            if ours != self.config.ice.ufrag {
                return;
            }
            match self.sessions.iter().position(|s| s.remote_ufrag == theirs && !s.dead) {
                Some(i) => Some(i),
                None if self.may_start(&theirs, now) => Some(self.start_session(theirs, source, destination, now)),
                None => {
                    log::debug!("phone connection from {source} not served (too many, or its ufrag ended recently)");
                    return;
                }
            }
        } else {
            None
        };
        let Ok(contents) = packet.try_into() else { return };
        let input = Input::Receive(now, Receive { proto: Protocol::Udp, source, destination, contents });
        let index = index.or_else(|| self.sessions.iter().rposition(|s| !s.dead && s.rtc.accepts(&input)));
        let Some(i) = index else { return };
        // (DTLS and SCTP travel only on the selected pair; STUN checks also on the others, e.g. while
        // the user answers a phone that asks)
        if !is_stun {
            self.sessions[i].via = destination;
        }
        if let Err(e) = self.sessions[i].rtc.handle_input(input) {
            log::debug!("phone connection {}: {e}", self.sessions[i].conn);
            // (a bad packet, perhaps forged by someone else, mustn't end a working connection)
            if !self.sessions[i].rtc.is_alive() {
                log::info!("phone connection {}: {e}", self.sessions[i].conn);
                self.sessions[i].end("WebRTC failed");
            }
        }
        self.drive(i);
        self.reap();
    }

    fn may_start(&mut self, remote_ufrag: &str, now: Instant) -> bool {
        while self.ended.front().is_some_and(|(_, at)| now.duration_since(*at) > ENDED_UFRAG_TIME) {
            self.ended.pop_front();
        }
        let pending = self.sessions.iter().filter(|s| s.phone.is_none()).count();
        self.sessions.len() < MAX_SESSIONS && pending < MAX_PENDING && !self.ended.iter().any(|(u, _)| u == remote_ufrag)
    }

    fn start_session(&mut self, remote_ufrag: String, source: SocketAddr, via: SocketAddr, now: Instant) -> usize {
        let mut rtc = RtcConfig::new()
            .set_ice_lite(true)
            .set_local_ice_credentials(self.config.ice.clone())
            .set_dtls_cert(self.config.cert.clone())
            // the phone's certificate isn't known in advance; it authenticates inside the channel
            .set_fingerprint_verification(false)
            .build(now);
        for (_, local) in &self.sockets {
            rtc.add_local_candidate(Candidate::host(*local, "udp").expect("the bound address is valid")).expect("a host candidate");
        }
        let mut api = rtc.direct_api();
        // str0m wants a remote fingerprint before DTLS; with verification off, any certificate passes
        api.set_remote_fingerprint(Fingerprint { hash_func: "sha-256".into(), bytes: vec![0; 32] });
        // an ICE-lite endpoint never sends checks, so the phone's ICE password isn't needed
        api.set_remote_ice_credentials(IceCreds { ufrag: remote_ufrag.clone(), pass: "unused-by-ice-lite".into() });
        api.set_ice_controlling(false);
        api.start_dtls(false).expect("DTLS starts once");
        api.start_sctp(false);
        let cid = api.create_data_channel(ChannelConfig { label: self.config.channel_label.into(), negotiated: Some(0), ..Default::default() });
        let conn = next_conn();
        log::debug!("phone connection {conn} from {source}: started");
        self.sessions.push(Session {
            conn,
            rtc,
            cid,
            remote_ufrag,
            started: now,
            next_timeout: now,
            phone: None,
            phone_name: None,
            reassembler: Reassembler::new(AUTH_MESSAGE_LIMIT),
            outbox: VecDeque::new(),
            close_at: None,
            dead: false,
            why: None,
            source,
            via,
            asking: None,
        });
        self.sessions.len() - 1
    }

    /// Runs a session until it waits for input: sends what it wants to send, handles its events.
    fn drive(&mut self, i: usize) {
        loop {
            if self.sessions[i].dead {
                return;
            }
            self.flush(i);
            let output = self.sessions[i].rtc.poll_output();
            match output {
                Ok(Output::Timeout(t)) => {
                    self.sessions[i].next_timeout = t;
                    return;
                }
                Ok(Output::Transmit(t)) => self.transmit(t.source, t.destination, &t.contents),
                Ok(Output::Event(event)) => match event {
                    RtcEvent::IceConnectionStateChange(IceConnectionState::Disconnected) => self.sessions[i].end("ICE disconnected"),
                    RtcEvent::ChannelClose(_) => self.sessions[i].end("the data channel closed"),
                    RtcEvent::ChannelData(data) => {
                        if data.binary {
                            self.sessions[i].end("a binary message arrived");
                            continue;
                        }
                        match String::from_utf8(data.data) {
                            Ok(frame) => self.frame(i, &frame),
                            Err(_) => self.sessions[i].end("a message wasn't UTF-8"),
                        }
                    }
                    _ => {}
                },
                Err(e) => {
                    log::info!("phone connection {}: {e}", self.sessions[i].conn);
                    self.sessions[i].end("WebRTC failed");
                }
            }
        }
    }

    /// Writes queued frames as long as the channel takes them (it says when it has room again).
    fn flush(&mut self, i: usize) {
        let s = &mut self.sessions[i];
        let cid = s.cid;
        let Some(mut channel) = s.rtc.channel(cid) else { return };
        while let Some(frame) = s.outbox.front() {
            match channel.write(false, frame.as_bytes()) {
                Ok(true) => {
                    s.outbox.pop_front();
                }
                Ok(false) => return,
                Err(_) => {
                    s.end("writing to the data channel failed");
                    return;
                }
            }
        }
    }

    fn frame(&mut self, i: usize, frame: &str) {
        let s = &mut self.sessions[i];
        if s.close_at.is_some() {
            return;
        }
        let message = match s.reassembler.push(frame) {
            Ok(Some(message)) => message,
            Ok(None) => return,
            Err(e) => {
                log::info!("phone connection {}: bad frame ({e:?})", s.conn);
                s.end("a bad frame arrived");
                return;
            }
        };
        if s.phone.is_some() {
            (self.events)(EndpointEvent::Message { conn: s.conn, text: message });
        } else if s.asking.is_some() {
            self.asking(i, &message);
        } else {
            self.hello(i, &message);
        }
    }

    fn reply(&mut self, i: usize, reply: &Reply) {
        let text = serde_json::to_string(reply).expect("a reply serializes");
        self.sessions[i].outbox.extend(split(&text));
    }

    /// Refuses the phone with `reason` (shown there); `why` is for the log
    fn deny(&mut self, i: usize, reason: &str, why: String) {
        self.refuse(i, reason, None, why);
    }

    fn refuse(&mut self, i: usize, reason: &str, refusal: Option<&str>, why: String) {
        let s = &self.sessions[i];
        log_failure(&mut self.failed, s.source.ip(), format!("phone connection {} from {}: {why}: refused", s.conn, s.source), &why);
        self.reply(i, &Reply::Denied { reason, refusal });
        self.sessions[i].close_at = Some(Instant::now() + LINGER);
    }

    /// The phone's proof of who it is
    fn hello(&mut self, i: usize, message: &str) {
        let Ok(hello) = serde_json::from_str::<Hello>(message) else {
            return self.deny(i, "Unexpected first message.", "unexpected first message".into());
        };
        // (a phone that isn't paired may only pair or ask from the home network or Tailscale)
        let source = self.sessions[i].source.ip();
        if matches!(hello, Hello::Pair { .. } | Hello::Ask { .. }) && !is_nearby(source) {
            return self.refuse(i, "Pair this phone on your own network.", Some("busy"), format!("a phone at {source} wants to pair or asks (not from an own network)"));
        }
        let state = Arc::clone(&self.config.state);
        let mut state = state.lock().unwrap();
        let (phone_id, phone_name, token) = match hello {
            Hello::Pair { secret, id, name, known } => {
                let open = self.pairing.as_ref().is_some_and(|(expected, until)| Instant::now() < *until && constant_time_eq(&secret, expected));
                if !open || !valid_phone_id(&id) {
                    drop(state);
                    let why = match &self.pairing {
                        None => "pairing isn't open",
                        Some((_, until)) if Instant::now() >= *until => "the code expired",
                        Some(_) if !open => "wrong code",
                        Some(_) => "invalid phone id",
                    };
                    return self.deny(i, "The pairing code is wrong or expired. Show a new code on the PC and scan it again.", format!("{} wants to pair ({why})", clean_name(&name)));
                }
                let token = random_hex(32);
                let name = clean_name(&name);
                let paired_at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
                let mut next = state.clone();
                next.pair_phone(Phone { id: id.clone(), name: name.clone(), token_hash: sha256_hex(&token), paired_at });
                if let Err(e) = (self.config.save)(&next) {
                    log::warn!("saving a paired phone failed: {e}");
                    drop(state);
                    return self.deny(i, "The PC couldn't save the pairing. Try again.", format!("{} wants to pair (saving failed)", clean_name(&name)));
                }
                *state = next;
                learn_known(&mut state, &known, &self.config.save);
                // a pairing code works once
                self.pairing = None;
                (self.events)(EndpointEvent::Paired { phone_id: id.clone(), phone_name: name.clone() });
                (id, name, Some(token))
            }
            Hello::Ask { id, name } => {
                let name = clean_name(&name);
                if !valid_phone_id(&id) {
                    drop(state);
                    return self.deny(i, "Unexpected first message.", "a phone asked with an invalid id".into());
                }
                if !self.config.answers_asks.load(Ordering::Relaxed) {
                    drop(state);
                    return self.refuse(i, "Open the app on this PC to accept this device.", Some("busy"), format!("{name} ({id}) asks to sync (nobody here to answer)"));
                }
                if state.was_removed(&id) {
                    drop(state);
                    return self.refuse(i, "This PC removed this phone.", Some("removed"), format!("{name} ({id}) asks to sync (removed here)"));
                }
                if state.is_blocked(&id, None) {
                    drop(state);
                    return self.refuse(i, "This PC refused to sync with this phone.", Some("refused"), format!("{name} ({id}) asks to sync (blocked here)"));
                }
                if state.refuse_requests {
                    drop(state);
                    return self.refuse(i, "This PC doesn't take requests from new devices right now.", Some("busy"), format!("{name} ({id}) asks to sync (requests are turned off)"));
                }
                if self.ask_cooldown.get(&source).is_some_and(|until| Instant::now() < *until) || self.ask_cooldown_ids.get(&id).is_some_and(|until| Instant::now() < *until) {
                    drop(state);
                    return self.refuse(i, "This PC isn't taking requests from this device right now. Try again later.", Some("busy"), format!("{name} ({id}) asks to sync (refused or gave up a moment ago)"));
                }
                // (one at a time, and not right after another: a second one waits)
                let too_soon = self.last_ask.is_some_and(|at| at.elapsed() < ASK_INTERVAL);
                if too_soon || self.sessions.iter().enumerate().any(|(j, o)| j != i && !o.dead && o.asking.is_some()) {
                    drop(state);
                    return self.refuse(i, "Another device is asking this PC. Try again in a moment.", Some("busy"), format!("{name} ({id}) asks to sync (another one asks already)"));
                }
                let pc_name = state.name.clone();
                drop(state);
                let nonce = random_hex(32);
                let device_id = self.config.device_id.clone();
                self.reply(i, &Reply::Ask { id: &device_id, name: &pc_name, commit: sha256_hex(&nonce) });
                self.last_ask = Some(Instant::now());
                let s = &mut self.sessions[i];
                log::info!("phone connection {} from {}: {name} ({id}) asks to sync", s.conn, s.source);
                s.asking = Some(Asking::Committed { phone_id: id, name, nonce });
                return;
            }
            Hello::Auth { id, token, name, known: told } => {
                let known = state.phone(&id).is_some_and(|p| constant_time_eq(&sha256_hex(&token), &p.token_hash));
                if !known {
                    let why = format!("{} ({id}) {}", clean_name(&name), if state.phone(&id).is_some() { "is paired, but its token is wrong" } else { "isn't paired" });
                    drop(state);
                    return self.deny(i, "This phone isn't paired with this PC (any more). Pair it again.", why);
                }
                let name = clean_name(&name);
                if state.phone(&id).is_some_and(|p| p.name != name) {
                    let mut next = state.clone();
                    if let Some(p) = next.phones.iter_mut().find(|p| p.id == id) {
                        p.name = name.clone();
                    }
                    // (only the name: not saving it is harmless)
                    if (self.config.save)(&next).is_ok() {
                        *state = next;
                    }
                }
                learn_known(&mut state, &told, &self.config.save);
                (id, name, None)
            }
        };
        let pc_name = state.name.clone();
        drop(state);
        self.authenticated(i, phone_id, phone_name, pc_name, token);
    }

    /// The phone proved who it is (or was accepted): messages flow from now on
    fn authenticated(&mut self, i: usize, phone_id: String, phone_name: String, pc_name: String, token: Option<String>) {
        // one connection per phone: an older one is replaced
        for (j, other) in self.sessions.iter_mut().enumerate() {
            if j != i && other.phone.as_deref() == Some(&phone_id) {
                other.end("replaced by a newer connection of the phone");
            }
        }
        let s = &self.sessions[i];
        log::info!("phone connection {} from {}: {phone_name} ({phone_id}) connected{}", s.conn, s.source, if token.is_some() { " (paired now)" } else { "" });
        self.failed.remove(&s.source.ip());
        let device_id = self.config.device_id.clone();
        let addresses = self.addresses();
        let via = self.sessions[i].via.to_string();
        let (reach, known) = {
            let state = self.config.state.lock().unwrap();
            (state.reach.clone(), state.tell_known(""))
        };
        self.reply(i, &Reply::Ok { id: &device_id, name: &pc_name, token, addresses, via, reach, known });
        let s = &mut self.sessions[i];
        s.phone = Some(phone_id.clone());
        s.phone_name = Some(phone_name.clone());
        s.reassembler.set_limit(MESSAGE_LIMIT);
        (self.events)(EndpointEvent::Connected { conn: s.conn, phone_id, phone_name });
    }

    /// A message from a phone asking to sync: its number, after this PC committed to its own
    fn asking(&mut self, i: usize, message: &str) {
        let s = &mut self.sessions[i];
        // (nothing more is expected once the code is shown, until the user answered)
        if !matches!(s.asking, Some(Asking::Committed { .. })) {
            return;
        }
        let Some(Asking::Committed { phone_id, name, nonce }) = s.asking.take() else { return };
        let theirs: Option<String> = serde_json::from_str::<serde_json::Value>(message).ok().filter(|m| m["t"] == "nonce").and_then(|m| m["nonce"].as_str().map(str::to_string));
        let Some(their_nonce) = theirs.filter(|n| is_nonce(n)) else {
            self.ask_cooldown.insert(s.source.ip(), Instant::now() + ASK_COOLDOWN);
            return self.deny(i, "Unexpected message.", format!("{name} ({phone_id}) asked strangely"));
        };
        let fingerprint = super::fingerprint_hex(&self.config.cert);
        let code = ask_code(self.config.channel_label, &phone_id, (&self.config.device_id, &fingerprint), &their_nonce, &nonce);
        self.reply(i, &Reply::Reveal { nonce });
        let (same_name, replaces) = {
            let state = self.config.state.lock().unwrap();
            let replaces = state.phone(&phone_id).map(|p| p.name.clone());
            (replaces.is_some() || state.phones.iter().any(|p| p.name.eq_ignore_ascii_case(&name)), replaces)
        };
        let s = &mut self.sessions[i];
        s.asking = Some(Asking::Shown { phone_id: phone_id.clone(), name: name.clone(), code: code.clone(), at: Instant::now() });
        (self.events)(EndpointEvent::Asked { conn: s.conn, phone_id, phone_name: name, code, same_name, replaces });
    }

    /// The user's answer to a phone asking: accepted (it gets a token, as if it had paired here),
    /// ignored (it may ask again later) or blocked
    fn answer(&mut self, conn: u64, code: &str, answer: Answer) {
        let Some(i) = self.sessions.iter().position(|s| s.conn == conn && !s.dead && matches!(&s.asking, Some(Asking::Shown { code: c, .. }) if c == code)) else {
            return;
        };
        let Some(Asking::Shown { phone_id, name, .. }) = self.sessions[i].asking.take() else { return };
        (self.events)(EndpointEvent::AskEnded { conn });
        match answer {
            Answer::Accept => {}
            Answer::Ignore => {
                self.ask_cooldown.insert(self.sessions[i].source.ip(), Instant::now() + ASK_COOLDOWN);
                self.ask_cooldown_ids.insert(phone_id.clone(), Instant::now() + ASK_COOLDOWN);
                return self.refuse(i, "This PC didn't accept this phone yet. Try again later.", Some("busy"), format!("{name} ({phone_id}) asked to sync: ignored"));
            }
            Answer::Block => {
                let device = BlockedDevice { id: phone_id.clone(), name: name.clone(), kind: "phone".into(), fingerprint: None, blocked_at: now_seconds() };
                let state = Arc::clone(&self.config.state);
                let mut state = state.lock().unwrap();
                let mut next = state.clone();
                next.block(device);
                match (self.config.save)(&next) {
                    Ok(()) => *state = next,
                    Err(e) => log::warn!("can't save the blocked phone: {e}"),
                }
                drop(state);
                return self.refuse(i, "This PC refused to sync with this phone.", Some("refused"), format!("{name} ({phone_id}) asked to sync: blocked"));
            }
        }
        let state = Arc::clone(&self.config.state);
        let mut state = state.lock().unwrap();
        let token = random_hex(32);
        let paired_at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let mut next = state.clone();
        next.pair_phone(Phone { id: phone_id.clone(), name: name.clone(), token_hash: sha256_hex(&token), paired_at });
        if let Err(e) = (self.config.save)(&next) {
            log::warn!("saving an accepted phone failed: {e}");
            drop(state);
            return self.deny(i, "The PC couldn't save it. Try again.", format!("{name} ({phone_id}) was accepted (saving failed)"));
        }
        *state = next;
        let pc_name = state.name.clone();
        drop(state);
        (self.events)(EndpointEvent::Paired { phone_id: phone_id.clone(), phone_name: name.clone() });
        self.authenticated(i, phone_id, name, pc_name, Some(token));
    }

    /// Removes finished sessions, telling the window about authenticated ones.
    fn reap(&mut self) {
        let events = &self.events;
        let ended = &mut self.ended;
        let failed = &mut self.failed;
        let cooldown = &mut self.ask_cooldown;
        let now = Instant::now();
        self.sessions.retain_mut(|s| {
            if !s.dead {
                return true;
            }
            s.rtc.disconnect();
            let why = s.why.unwrap_or("ended");
            let lasted = now.duration_since(s.started).as_secs_f64();
            if s.phone.is_some() {
                log::info!("phone connection {} from {} ended after {lasted:.1} s: {why}", s.conn, s.source);
            } else if s.close_at.is_none() {
                // (a refused one was logged when it was refused)
                log_failure(failed, s.source.ip(), format!("phone connection {} from {} ended after {lasted:.1} s, before the phone proved who it is: {why}", s.conn, s.source), why);
            }
            ended.push_back((std::mem::take(&mut s.remote_ufrag), now));
            if s.phone.is_some() {
                events(EndpointEvent::Closed { conn: s.conn });
            }
            if s.asking.is_some() {
                // (it gave up asking: not heard again for a while)
                cooldown.insert(s.source.ip(), now + ASK_COOLDOWN);
                if matches!(s.asking, Some(Asking::Shown { .. })) {
                    events(EndpointEvent::AskEnded { conn: s.conn });
                }
            }
            false
        });
    }

    fn close_all(&mut self) {
        for s in &mut self.sessions {
            s.end("sync stopped");
        }
        self.reap();
    }
}

/// Logs how a connection from `ip` failed, unless the last one from there failed the same way (`key`)
fn log_failure(failed: &mut HashMap<IpAddr, String>, ip: IpAddr, line: String, key: &str) {
    if failed.get(&ip).map(String::as_str) != Some(key) {
        log::info!("{line}{}", if failed.contains_key(&ip) { "" } else { " (the same failure from there isn't logged again until a phone gets through)" });
        failed.insert(ip, key.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::super::framing::{split, Reassembler};
    use super::super::state::SyncState;
    use super::*;
    use std::sync::mpsc;
    use std::sync::Once;

    fn crypto() {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| str0m::crypto::from_feature_flags().install_process_default());
    }

    #[test]
    fn reads_the_ufrags_of_a_binding_request() {
        // header: binding request, length 12, magic cookie, transaction id; USERNAME "ab:cd" (padded)
        let mut packet = vec![0x00, 0x01, 0x00, 0x0c, 0x21, 0x12, 0xA4, 0x42];
        packet.extend([0; 12]);
        packet.extend([0x00, 0x06, 0x00, 0x05]);
        packet.extend(b"ab:cd\0\0\0");
        assert_eq!(stun_usernames(&packet), Some(("ab".into(), "cd".into())));
        // a binding response (0x0101) or no STUN at all
        packet[1] = 0x01;
        packet[0] = 0x01;
        assert_eq!(stun_usernames(&packet), None);
        assert_eq!(stun_usernames(b"\x16\xfe\xfd hello dtls"), None);
    }

    /// The PC's endpoint, serving on this machine's loopback address (a home address too)
    struct Server {
        address: SocketAddr,
        ice: IceCreds,
        fingerprint: Fingerprint,
        commands: mpsc::Sender<Command>,
        events: mpsc::Receiver<EndpointEvent>,
        state: Arc<Mutex<SyncState>>,
    }

    fn server() -> Option<Server> {
        server_on(&["127.0.0.1".parse().unwrap()])
    }

    /// Serving on each of `ips` (one port); phones connect to the last one
    fn server_on(ips: &[IpAddr]) -> Option<Server> {
        crypto();
        let cert = str0m::crypto::from_feature_flags().dtls_provider.generate_certificate().unwrap();
        let state = Arc::new(Mutex::new(serde_json::from_value::<SyncState>(serde_json::json!({
            "deviceId": "00000000000000aa", "name": "Test PC", "certificate": "00", "privateKey": "00",
            "iceUfrag": "pcufrag1", "icePass": "pcpassword-0123456789ab", "port": 0, "tcpPort": 0, "phones": []
        })).unwrap()));
        let sockets = crate::sync::net::bind_udp(ips, 0, 5).unwrap();
        let address = sockets.last().unwrap().local_addr().unwrap();
        let ice = IceCreds { ufrag: "pcufrag1".into(), pass: "pcpassword-0123456789ab".into() };
        let fingerprint = {
            let mut probe = RtcConfig::new().set_dtls_cert(cert.clone()).build(Instant::now());
            probe.direct_api().local_dtls_fingerprint().clone()
        };
        let (event_tx, events) = mpsc::channel();
        let config = EndpointConfig { channel_label: "discipline", cert, ice: ice.clone(), device_id: "00000000000000aa".into(), state: Arc::clone(&state), save: Box::new(|_| Ok(())), answers_asks: Arc::new(AtomicBool::new(true)) };
        let endpoint = Endpoint::new(sockets, config, Box::new(move |e| { let _ = event_tx.send(e); })).unwrap();
        let (commands, receiver) = mpsc::channel();
        std::thread::spawn(move || endpoint.run(receiver));
        Some(Server { address, ice, fingerprint, commands, events, state })
    }

    /// A phone, as the browser would act: full ICE (controlling), DTLS client, negotiated channel 0
    struct Phone {
        rtc: Rtc,
        socket: UdpSocket,
        local: SocketAddr,
        cid: ChannelId,
        open: bool,
        inbox: Vec<String>,
        reassembler: Reassembler,
        outbox: VecDeque<String>,
    }

    impl Phone {
        fn connect(server: &Server, fingerprint: Fingerprint) -> Phone {
            let socket = UdpSocket::bind(SocketAddr::new(server.address.ip(), 0)).unwrap();
            let local = socket.local_addr().unwrap();
            let mut rtc = RtcConfig::new().build(Instant::now());
            rtc.add_local_candidate(Candidate::host(local, "udp").unwrap()).unwrap();
            rtc.add_remote_candidate(Candidate::host(server.address, "udp").unwrap());
            let mut api = rtc.direct_api();
            api.set_remote_fingerprint(fingerprint);
            api.set_remote_ice_credentials(server.ice.clone());
            api.set_ice_controlling(true);
            api.start_dtls(true).unwrap();
            api.start_sctp(true);
            let cid = api.create_data_channel(ChannelConfig { label: "discipline".into(), negotiated: Some(0), ..Default::default() });
            Phone { rtc, socket, local, cid, open: false, inbox: Vec::new(), reassembler: Reassembler::new(usize::MAX), outbox: VecDeque::new() }
        }

        fn send(&mut self, text: &str) {
            self.outbox.extend(split(text));
        }

        /// Runs until `done` or the time is up; returns whether `done` became true
        fn run_until(&mut self, mut done: impl FnMut(&Phone) -> bool, seconds: u64) -> bool {
            let end = Instant::now() + Duration::from_secs(seconds);
            let mut buf = vec![0u8; 2048];
            while Instant::now() < end {
                if done(self) {
                    return true;
                }
                if self.open
                    && let Some(mut channel) = self.rtc.channel(self.cid)
                {
                    while let Some(frame) = self.outbox.front() {
                        if channel.write(false, frame.as_bytes()).unwrap() {
                            self.outbox.pop_front();
                        } else {
                            break;
                        }
                    }
                }
                let timeout = loop {
                    match self.rtc.poll_output() {
                        Ok(Output::Timeout(t)) => break t,
                        Ok(Output::Transmit(t)) => {
                            self.socket.send_to(&t.contents, t.destination).unwrap();
                        }
                        Ok(Output::Event(RtcEvent::ChannelOpen(..))) => self.open = true,
                        Ok(Output::Event(RtcEvent::ChannelData(d))) => {
                            if let Some(m) = self.reassembler.push(&String::from_utf8(d.data).unwrap()).unwrap() {
                                self.inbox.push(m);
                            }
                        }
                        Ok(Output::Event(_)) => {}
                        Err(e) => panic!("phone: {e:?}"),
                    }
                };
                let wait = timeout.saturating_duration_since(Instant::now()).clamp(Duration::from_millis(1), Duration::from_millis(20));
                self.socket.set_read_timeout(Some(wait)).unwrap();
                match self.socket.recv_from(&mut buf) {
                    Ok((n, source)) => {
                        let input = Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: self.local, contents: buf[..n].try_into().unwrap() });
                        self.rtc.handle_input(input).unwrap();
                    }
                    Err(_) => self.rtc.handle_input(Input::Timeout(Instant::now())).unwrap(),
                }
            }
            done(self)
        }
    }

    fn next_event(server: &Server, phone: &mut Phone, seconds: u64) -> Option<EndpointEvent> {
        let mut found = None;
        phone.run_until(|_| { found = found.take().or_else(|| server.events.try_recv().ok()); found.is_some() }, seconds);
        found
    }

    fn reply(phone: &mut Phone) -> serde_json::Value {
        assert!(phone.run_until(|p| !p.inbox.is_empty(), 10), "no reply");
        serde_json::from_str(&phone.inbox.remove(0)).unwrap()
    }

    /// A phone handed this PC asks: the code exchange, then the user's answer
    fn ask(server: &Server, phone: &mut Phone, answer: Option<Answer>) -> serde_json::Value {
        phone.send(r#"{"t":"ask","id":"0123456789abcdef","name":"Handed phone"}"#);
        let asked = reply(phone);
        assert_eq!(asked["t"], "ask");
        assert_eq!(asked["id"], "00000000000000aa");
        let commit = asked["commit"].as_str().unwrap().to_string();
        let nonce = "ab".repeat(32);
        phone.send(&format!(r#"{{"t":"nonce","nonce":"{nonce}"}}"#));
        let reveal = reply(phone);
        assert_eq!(reveal["t"], "reveal");
        let theirs = reveal["nonce"].as_str().unwrap();
        // the PC's number is the one it committed to before it knew the phone's
        assert_eq!(sha256_hex(theirs), commit);
        let fingerprint: String = server.fingerprint.bytes.iter().map(|b| format!("{b:02x}")).collect();
        let code = ask_code("discipline", "0123456789abcdef", ("00000000000000aa", &fingerprint), &nonce, theirs);
        let Some(EndpointEvent::Asked { conn, phone_id, code: shown, same_name, replaces, .. }) = next_event(server, phone, 5) else { panic!("not asked") };
        assert!(!same_name);
        assert_eq!(replaces, None);
        assert_eq!((phone_id.as_str(), shown.as_str()), ("0123456789abcdef", code.as_str()));
        let Some(answer) = answer else { return serde_json::Value::Null };
        // (more from the phone meanwhile changes nothing: the user's answer still counts)
        phone.send(r#"{"t":"nonce","nonce":"junk"}"#);
        // (another code is the wrong one: nothing happens)
        server.commands.send(Command::Answer { conn, code: "000 000".into(), answer: Answer::Accept }).unwrap();
        server.commands.send(Command::Answer { conn, code, answer }).unwrap();
        reply(phone)
    }

    #[test]
    fn a_phone_handed_this_pc_asks_and_is_accepted_with_a_token() {
        let Some(server) = server() else { return eprintln!("no local network address: skipped") };
        let mut phone = Phone::connect(&server, server.fingerprint.clone());
        let ok = ask(&server, &mut phone, Some(Answer::Accept));
        assert_eq!(ok["t"], "ok");
        let token = ok["token"].as_str().unwrap().to_string();
        // the popup closes, the phone is stored and connected
        let events: Vec<EndpointEvent> = (0..3).filter_map(|_| next_event(&server, &mut phone, 5)).collect();
        assert!(matches!(events[0], EndpointEvent::AskEnded { .. }), "{events:?}");
        assert_eq!(events[1], EndpointEvent::Paired { phone_id: "0123456789abcdef".into(), phone_name: "Handed phone".into() });
        assert!(matches!(&events[2], EndpointEvent::Connected { phone_id, .. } if phone_id == "0123456789abcdef"), "{events:?}");
        assert_eq!(server.state.lock().unwrap().phone("0123456789abcdef").unwrap().token_hash, sha256_hex(&token));
    }

    #[test]
    fn an_ignored_phone_may_ask_later_a_blocked_one_is_refused_without_asking() {
        let Some(server) = server() else { return eprintln!("no local network address: skipped") };
        let mut phone = Phone::connect(&server, server.fingerprint.clone());
        let denied = ask(&server, &mut phone, Some(Answer::Ignore));
        assert_eq!((denied["t"].as_str(), denied["refusal"].as_str()), (Some("denied"), Some("busy")));
        assert!(server.state.lock().unwrap().phone("0123456789abcdef").is_none());

        // (ignored: not heard for a moment)
        std::thread::sleep(ASK_COOLDOWN + Duration::from_millis(200));
        // (the first popup's closing)
        while server.events.try_recv().is_ok() {}
        let mut again = Phone::connect(&server, server.fingerprint.clone());
        let denied = ask(&server, &mut again, Some(Answer::Block));
        assert_eq!(denied["refusal"], "refused");
        assert_eq!(server.state.lock().unwrap().blocked.iter().map(|b| (b.id.as_str(), b.kind.as_str())).collect::<Vec<_>>(), [("0123456789abcdef", "phone")]);
        let mut blocked = Phone::connect(&server, server.fingerprint.clone());
        blocked.send(r#"{"t":"ask","id":"0123456789abcdef","name":"Handed phone"}"#);
        assert_eq!(reply(&mut blocked)["refusal"], "refused");

        server.state.lock().unwrap().blocked.clear();
        server.state.lock().unwrap().removed.push("0123456789abcdef".into());
        // (refused: that address isn't heard for a moment)
        std::thread::sleep(ASK_COOLDOWN + Duration::from_millis(200));
        let mut again = Phone::connect(&server, server.fingerprint.clone());
        again.send(r#"{"t":"ask","id":"0123456789abcdef","name":"Handed phone"}"#);
        let denied = reply(&mut again);
        assert_eq!(denied["refusal"], "removed");
    }

    #[test]
    fn pairs_exchanges_large_messages_and_reconnects_with_the_token() {
        crate::desktop::log_buffer::capture();
        let Some(server) = server() else { return eprintln!("no local network address: skipped") };
        server.commands.send(Command::Pairing(Some(("the-secret".into(), Instant::now() + Duration::from_secs(60))))).unwrap();

        let mut phone = Phone::connect(&server, server.fingerprint.clone());
        phone.send(r#"{"t":"pair","secret":"the-secret","id":"0123456789abcdef","name":"Test phone"}"#);
        let ok = reply(&mut phone);
        assert_eq!(ok["t"], "ok");
        assert_eq!(ok["id"], "00000000000000aa");
        assert_eq!(ok["name"], "Test PC");
        // where the phone reaches this PC: every address it serves on
        assert_eq!(ok["addresses"], serde_json::json!([server.address.to_string()]));
        // (no `reach` while the user set none in Keel)
        assert!(ok.get("reach").is_none());
        let token = ok["token"].as_str().unwrap().to_string();
        assert_eq!(next_event(&server, &mut phone, 5), Some(EndpointEvent::Paired { phone_id: "0123456789abcdef".into(), phone_name: "Test phone".into() }));
        let Some(EndpointEvent::Connected { conn, phone_id, .. }) = next_event(&server, &mut phone, 5) else { panic!("not connected") };
        assert_eq!(phone_id, "0123456789abcdef");
        // only the token's hash is kept
        assert_eq!(server.state.lock().unwrap().phone(&phone_id).unwrap().token_hash, sha256_hex(&token));
        // listed as connected (Keel's desktop app hands the connections over with this)
        let (tx, rx) = mpsc::channel();
        server.commands.send(Command::Connections(tx)).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), vec![(conn, phone_id.clone(), "Test phone".to_string())]);

        // a large message each way, with multi-byte characters across frame borders
        let big: String = "Grüße € ".repeat(150_000);
        phone.send(&big);
        assert_eq!(next_event(&server, &mut phone, 20), Some(EndpointEvent::Message { conn, text: big.clone() }));
        server.commands.send(Command::Send { conn, text: big.clone() }).unwrap();
        assert!(phone.run_until(|p| !p.inbox.is_empty(), 20));
        assert_eq!(phone.inbox.remove(0), big);

        // the pairing code worked once
        let mut other = Phone::connect(&server, server.fingerprint.clone());
        other.send(r#"{"t":"pair","secret":"the-secret","id":"fedcba9876543210","name":"Intruder"}"#);
        assert_eq!(reply(&mut other)["t"], "denied");

        // later: the token, on a new connection, replaces the old one
        // (with how the user wants this PC reached, set in Keel: told, and a removed address isn't told)
        let reach = crate::sync::net::Reach { at: 7, addresses: vec![crate::sync::net::ReachAddress { ip: "100.64.0.9".into(), pinned: true }], removed: vec![server.address.ip().to_string()] };
        server.state.lock().unwrap().reach = Some(reach.clone());
        // (and they tell each other what they know about the PCs both have: here C, at 100.64.0.3;
        // this PC's user removed C's old address)
        let mut pc_c = crate::sync::state::PairedPc::new("00000000000000c3".into(), "Gamma".into(), "cd".repeat(32), 1);
        pc_c.learn("192.168.1.30:47000".parse().unwrap(), 5, true);
        pc_c.remove_address("192.168.1.31:47000", 6);
        server.state.lock().unwrap().pcs.push(pc_c);
        let mut again = Phone::connect(&server, server.fingerprint.clone());
        again.send(&format!(r#"{{"t":"auth","id":"0123456789abcdef","token":"{token}","name":"Test phone","known":[{{"id":"00000000000000c3","ips":[{{"ip":"100.64.0.3","seen":7}}]}},{{"id":"00000000000000aa","ips":[{{"ip":"100.64.0.1","seen":7}}]}}]}}"#));
        let ok = reply(&mut again);
        assert_eq!(ok["t"], "ok");
        assert_eq!(crate::sync::net::Reach::from_value(&ok["reach"]), Some(reach));
        assert_eq!(ok["addresses"], serde_json::json!([]));
        assert_eq!(ok["known"], serde_json::json!([{ "id": "00000000000000c3", "ips": [{ "ip": "192.168.1.30", "seen": 5 }, { "ip": "100.64.0.3", "seen": 7 }, { "ip": "192.168.1.31", "seen": 0, "gone": 6 }] }]));
        assert!(server.state.lock().unwrap().pc("00000000000000c3").unwrap().addresses.0.iter().any(|a| a.address == "100.64.0.3:47000"));
        let mut seen = Vec::new();
        again.run_until(|_| { while let Ok(e) = server.events.try_recv() { seen.push(e); } seen.len() >= 2 }, 5);
        assert!(seen.contains(&EndpointEvent::Closed { conn }), "{seen:?}");
        assert!(seen.iter().any(|e| matches!(e, EndpointEvent::Connected { phone_id, .. } if phone_id == "0123456789abcdef")), "{seen:?}");

        // the log says what happened, never the pairing secret or the token
        use crate::desktop::log_buffer::lines_with;
        assert!(!lines_with("Test phone (0123456789abcdef) connected (paired now)").is_empty(), "no log lines captured");
        assert!(!lines_with("Intruder wants to pair (pairing isn't open): refused").is_empty());
        assert_eq!(lines_with("the-secret"), Vec::<String>::new());
        assert_eq!(lines_with(&token), Vec::<String>::new());
        assert_eq!(lines_with(&token[..16]), Vec::<String>::new());
    }

    #[test]
    fn refuses_unknown_phones_wrong_tokens_and_closed_pairing() {
        crate::desktop::log_buffer::capture();
        let Some(server) = server() else { return eprintln!("no local network address: skipped") };
        let cases = [
            // pairing isn't open
            r#"{"t":"pair","secret":"anything","id":"0123456789abcdef","name":"x"}"#.to_string(),
            // never paired
            r#"{"t":"auth","id":"0123456789abcdef","token":"guess","name":"x"}"#.to_string(),
            // not a proof at all
            r#"{"t":"hello"}"#.to_string(),
        ];
        for first in cases {
            let mut phone = Phone::connect(&server, server.fingerprint.clone());
            phone.send(&first);
            assert_eq!(reply(&mut phone)["t"], "denied", "{first}");
        }
        // nothing ever connected
        std::thread::sleep(Duration::from_millis(200));
        assert!(server.events.try_iter().all(|e| !matches!(e, EndpointEvent::Connected { .. })));
        // the refusals are logged with their reason, the guessed token and secret aren't
        use crate::desktop::log_buffer::lines_with;
        assert!(!lines_with("x (0123456789abcdef) isn't paired").is_empty(), "no log lines captured");
        // a phone that tries again and again is refused the same way: logged once (again only after another failure)
        let mut logged = 0;
        for attempt in 0..3 {
            let mut phone = Phone::connect(&server, server.fingerprint.clone());
            phone.send(r#"{"t":"auth","id":"0123456789abcdef","token":"guess","name":"x"}"#);
            assert_eq!(reply(&mut phone)["t"], "denied");
            if attempt == 0 {
                logged = lines_with("x (0123456789abcdef) isn't paired").len();
            }
        }
        assert_eq!(lines_with("x (0123456789abcdef) isn't paired").len(), logged, "{:?}", lines_with("phone connection"));
        assert_eq!(lines_with("guess"), Vec::<String>::new());
        assert_eq!(lines_with("anything"), Vec::<String>::new());
    }

    /// Two loopback addresses stand in for the home network and Tailscale (not on macOS: only 127.0.0.1)
    #[test]
    #[cfg(not(target_os = "macos"))]
    fn serves_on_every_address_and_tells_the_phone_all_of_them() {
        let ips: Vec<IpAddr> = vec!["127.0.0.1".parse().unwrap(), "127.0.0.2".parse().unwrap()];
        let server = server_on(&ips).unwrap();
        server.commands.send(Command::Pairing(Some(("the-secret".into(), Instant::now() + Duration::from_secs(60))))).unwrap();
        // the phone reaches the second address: answered from that one's socket
        let mut phone = Phone::connect(&server, server.fingerprint.clone());
        phone.send(r#"{"t":"pair","secret":"the-secret","id":"0123456789abcdef","name":"Test phone"}"#);
        let ok = reply(&mut phone);
        assert_eq!(ok["t"], "ok");
        let port = server.address.port();
        assert_eq!(ok["addresses"], serde_json::json!([format!("127.0.0.1:{port}"), format!("127.0.0.2:{port}")]));
        // and which one it reached (its browser may not say)
        assert_eq!(ok["via"], format!("127.0.0.2:{port}"));
    }

    #[test]
    fn a_paired_phone_is_served_from_anywhere_pairing_and_asking_only_from_nearby() {
        crypto();
        let cert = str0m::crypto::from_feature_flags().dtls_provider.generate_certificate().unwrap();
        let state = Arc::new(Mutex::new(serde_json::from_value::<SyncState>(serde_json::json!({
            "deviceId": "00000000000000aa", "name": "Test PC", "certificate": "00", "privateKey": "00",
            "iceUfrag": "pcufrag1", "icePass": "pcpassword-0123456789ab", "port": 0, "tcpPort": 0,
            "phones": [{ "id": "0123456789abcdef", "name": "Phone", "tokenHash": sha256_hex("the-token"), "pairedAt": 1 }]
        })).unwrap()));
        let ice = IceCreds { ufrag: "pcufrag1".into(), pass: "pcpassword-0123456789ab".into() };
        let config = EndpointConfig { channel_label: "discipline", cert, ice, device_id: "00000000000000aa".into(), state, save: Box::new(|_| Ok(())), answers_asks: Arc::new(AtomicBool::new(true)) };
        let mut endpoint = Endpoint::new(vec![UdpSocket::bind("127.0.0.1:0").unwrap()], config, Box::new(|_| {})).unwrap();
        endpoint.pairing = Some(("the-secret".into(), Instant::now() + Duration::from_secs(60)));
        let now = Instant::now();
        let session = |endpoint: &mut Endpoint, ufrag: &str, source: &str| endpoint.start_session(ufrag.into(), source.parse().unwrap(), "192.168.1.10:47680".parse().unwrap(), now);
        // from the internet: the token counts, pairing and asking don't
        let i = session(&mut endpoint, "u1", "203.0.113.5:40000");
        endpoint.hello(i, r#"{"t":"auth","id":"0123456789abcdef","token":"the-token","name":"Phone"}"#);
        assert_eq!(endpoint.sessions[i].phone.as_deref(), Some("0123456789abcdef"));
        for first in [r#"{"t":"pair","secret":"the-secret","id":"fedcba9876543210","name":"x"}"#, r#"{"t":"ask","id":"fedcba9876543210","name":"x"}"#] {
            let i = session(&mut endpoint, &format!("u{}", first.len()), "203.0.113.5:40001");
            endpoint.hello(i, first);
            assert!(endpoint.sessions[i].phone.is_none() && endpoint.sessions[i].asking.is_none() && endpoint.sessions[i].close_at.is_some(), "{first}");
        }
        assert!(endpoint.pairing.is_some(), "the code still works");
        // over Tailscale: pairing works
        let i = session(&mut endpoint, "u9", "100.64.0.7:40000");
        endpoint.hello(i, r#"{"t":"pair","secret":"the-secret","id":"fedcba9876543210","name":"x"}"#);
        assert_eq!(endpoint.sessions[i].phone.as_deref(), Some("fedcba9876543210"));
    }

    #[test]
    fn strangers_and_ended_connections_are_limited() {
        crypto();
        let cert = str0m::crypto::from_feature_flags().dtls_provider.generate_certificate().unwrap();
        let state = Arc::new(Mutex::new(serde_json::from_value::<SyncState>(serde_json::json!({
            "deviceId": "00000000000000aa", "name": "Test PC", "certificate": "00", "privateKey": "00",
            "iceUfrag": "pcufrag1", "icePass": "pcpassword-0123456789ab", "port": 0, "tcpPort": 0, "phones": []
        })).unwrap()));
        let ice = IceCreds { ufrag: "pcufrag1".into(), pass: "pcpassword-0123456789ab".into() };
        let config = EndpointConfig { channel_label: "discipline", cert, ice, device_id: "00000000000000aa".into(), state, save: Box::new(|_| Ok(())), answers_asks: Arc::new(AtomicBool::new(true)) };
        let mut endpoint = Endpoint::new(vec![UdpSocket::bind("127.0.0.1:0").unwrap()], config, Box::new(|_| {})).unwrap();
        let now = Instant::now();
        // unauthenticated connections are capped
        for i in 0..MAX_PENDING {
            assert!(endpoint.may_start(&format!("u{i}"), now));
            endpoint.start_session(format!("u{i}"), "192.168.1.30:50000".parse().unwrap(), "192.168.1.10:47680".parse().unwrap(), now);
        }
        assert!(!endpoint.may_start("another", now));
        // connection numbers never repeat
        let conns: std::collections::HashSet<u64> = endpoint.sessions.iter().map(|s| s.conn).collect();
        assert_eq!(conns.len(), MAX_PENDING);
        // an ended connection's ufrag isn't served again for a while
        endpoint.sessions[0].dead = true;
        endpoint.reap();
        assert!(endpoint.may_start("another", now));
        assert!(!endpoint.may_start("u0", now));
        assert!(endpoint.may_start("u0", now + ENDED_UFRAG_TIME + Duration::from_secs(1)));
    }

    #[test]
    fn a_phone_expecting_another_pc_key_never_connects() {
        let Some(server) = server() else { return eprintln!("no local network address: skipped") };
        let wrong = Fingerprint { hash_func: "sha-256".into(), bytes: vec![7; 32] };
        let mut phone = Phone::connect(&server, wrong);
        // the phone aborts the DTLS handshake: the channel never opens
        let opened = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| phone.run_until(|p| p.open, 5)));
        assert!(!matches!(opened, Ok(true)));
    }
}
