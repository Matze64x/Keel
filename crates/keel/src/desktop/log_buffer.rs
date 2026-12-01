//! The newest log records in memory, for keel/log's `text()` in the window (command `keel_log`):
//! Keel's own (`keel::…`) from Info up, anything else from Warn up. Events only: no data, tokens or
//! secrets are logged anywhere in Keel. Fed by tauri-plugin-log's `Dispatch` target
//! (`keel::desktop::setup`); lost when the app exits.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// How many records are kept (the newest)
pub const CAPACITY: usize = 500;
/// Longer messages are cut
const MESSAGE_LIMIT: usize = 1000;

/// One record, as `keel_log` returns it (keel/log reads these names)
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LogEntry {
    /// ms since 1970
    pub time: u64,
    /// "ERROR", "WARN", "INFO", …
    pub level: String,
    /// The module, e.g. "keel::sync::endpoint"
    pub target: String,
    pub message: String,
}

/// A ring of the newest records
pub struct LogBuffer {
    entries: Mutex<VecDeque<LogEntry>>,
    capacity: usize,
}

impl LogBuffer {
    pub const fn new(capacity: usize) -> Self {
        LogBuffer { entries: Mutex::new(VecDeque::new()), capacity }
    }

    pub fn push(&self, entry: LogEntry) {
        let mut entries = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        while entries.len() >= self.capacity {
            entries.pop_front();
        }
        entries.push_back(entry);
    }

    /// The kept records, oldest first
    pub fn entries(&self) -> Vec<LogEntry> {
        self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner).iter().cloned().collect()
    }
}

/// The app's records (the logger is global: one per process)
pub static BUFFER: LogBuffer = LogBuffer::new(CAPACITY);

/// Whether a record goes into the buffer: Keel's own from Info up, anything else from Warn up.
pub fn wanted(metadata: &log::Metadata<'_>) -> bool {
    let target = metadata.target();
    let keel = target == "keel" || target.starts_with("keel::");
    metadata.level() <= if keel { log::Level::Info } else { log::Level::Warn }
}

/// The entry for a record, timed now
pub fn entry_of(record: &log::Record<'_>) -> LogEntry {
    let time = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let mut message = record.args().to_string();
    if message.len() > MESSAGE_LIMIT {
        let mut end = MESSAGE_LIMIT;
        while !message.is_char_boundary(end) {
            end -= 1;
        }
        message.truncate(end);
    }
    LogEntry { time, level: record.level().to_string(), target: record.target().to_string(), message }
}

/// The `Dispatch` for tauri-plugin-log's `TargetKind::Dispatch`: filtered (`wanted`) into `BUFFER`.
pub fn dispatch() -> tauri_plugin_log::fern::Dispatch {
    tauri_plugin_log::fern::Dispatch::new().filter(wanted).chain(tauri_plugin_log::fern::Output::call(|record| BUFFER.push(entry_of(record))))
}

/// The newest log records of the app's Rust side (keel/log's `text()` merges them with the window's).
#[tauri::command]
pub fn keel_log() -> Vec<LogEntry> {
    BUFFER.entries()
}

/// For the crate's tests: Keel's log lines go into `BUFFER`, as in the app (once per test process).
#[cfg(all(test, feature = "sync"))]
pub(crate) fn capture() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let (_, logger) = dispatch().into_log();
        // (another test logger may be set: then nothing is captured, and the tests that look say so)
        if log::set_boxed_logger(logger).is_ok() {
            log::set_max_level(log::LevelFilter::Info);
        }
    });
}

/// For the crate's tests: the captured lines (`capture`) that mention `text`
#[cfg(all(test, feature = "sync"))]
pub(crate) fn lines_with(text: &str) -> Vec<String> {
    BUFFER.entries().into_iter().map(|e| e.message).filter(|m| m.contains(text)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record<'a>(level: log::Level, target: &'a str, args: std::fmt::Arguments<'a>) -> log::Record<'a> {
        log::Record::builder().level(level).target(target).args(args).build()
    }

    #[test]
    fn keeps_the_newest_records() {
        let buffer = LogBuffer::new(3);
        for i in 0..5u64 {
            buffer.push(LogEntry { time: i, level: "INFO".into(), target: "keel".into(), message: format!("m{i}") });
        }
        let kept: Vec<String> = buffer.entries().into_iter().map(|e| e.message).collect();
        assert_eq!(kept, ["m2", "m3", "m4"]);
    }

    #[test]
    fn keel_from_info_others_from_warn() {
        let wanted_at = |level, target| wanted(&log::Metadata::builder().level(level).target(target).build());
        assert!(wanted_at(log::Level::Info, "keel::sync::endpoint"));
        assert!(wanted_at(log::Level::Info, "keel"));
        assert!(!wanted_at(log::Level::Debug, "keel::sync::pcs"));
        assert!(!wanted_at(log::Level::Info, "keelhaul"));
        assert!(!wanted_at(log::Level::Info, "str0m::ice"));
        assert!(wanted_at(log::Level::Warn, "str0m::ice"));
        assert!(wanted_at(log::Level::Error, "tauri"));
    }

    #[test]
    fn an_entry_has_the_records_level_target_and_message() {
        let entry = entry_of(&record(log::Level::Warn, "keel::updater", format_args!("can't {}", "check")));
        assert_eq!((entry.level.as_str(), entry.target.as_str(), entry.message.as_str()), ("WARN", "keel::updater", "can't check"));
        assert!(entry.time > 1_700_000_000_000);
        let long = "é".repeat(MESSAGE_LIMIT);
        let entry = entry_of(&record(log::Level::Info, "keel", format_args!("{long}")));
        assert!(entry.message.len() <= MESSAGE_LIMIT && entry.message.chars().all(|c| c == 'é'));
    }

    #[test]
    fn the_command_returns_the_fields_keel_log_reads() {
        let entry = LogEntry { time: 1, level: "INFO".into(), target: "keel::sync".into(), message: "m".into() };
        assert_eq!(serde_json::to_value(&entry).unwrap(), serde_json::json!({ "time": 1, "level": "INFO", "target": "keel::sync", "message": "m" }));
    }

    #[test]
    fn the_dispatch_fills_the_buffer() {
        let (_, logger) = dispatch().into_log();
        logger.log(&record(log::Level::Info, "keel::sync::pcs", format_args!("dispatch test line")));
        logger.log(&record(log::Level::Info, "other", format_args!("not kept")));
        let kept: Vec<String> = BUFFER.entries().into_iter().map(|e| e.message).collect();
        assert!(kept.iter().any(|m| m == "dispatch test line"));
        assert!(!kept.iter().any(|m| m == "not kept"));
    }
}
