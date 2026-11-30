//! The Rust side the apps share: the Tauri desktop shell (`desktop`: single instance, the file
//! commands, portable mode, the main window) and the transport and pairing of sync (`sync`: phones
//! over WebRTC, other PCs over TLS). Everything app-specific comes in as a literal [`Config`].
//!
//! The commands keep the names Keel's TypeScript side (keel/desktop, keel/sync) invokes them by:
//! they are plain app commands, registered by [`generate_handler!`] in the app's own handler.

#[cfg(feature = "desktop")]
pub mod desktop;
#[cfg(feature = "sync")]
pub mod sync;

/// The app's names, as on users' devices and on the wire: literal values, never derived.
#[cfg(feature = "sync")]
pub mod known;

#[cfg(feature = "desktop")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    pub desktop: desktop::Config,
    #[cfg(feature = "sync")]
    pub sync: sync::Config,
}

/// `tauri::generate_handler!` with Keel's commands (those of the enabled features) and the app's own:
/// `keel::generate_handler![]`, or `keel::generate_handler![my_command, …]`. An app's own
/// `tauri::generate_handler!` would replace Keel's commands (a builder has one handler).
#[cfg(all(feature = "desktop", not(feature = "sync")))]
#[macro_export]
macro_rules! generate_handler {
    ($($command:path),* $(,)?) => {
        ::tauri::generate_handler![
            $crate::desktop::files::read_file,
            $crate::desktop::files::write_file,
            $crate::desktop::files::file_exists,
            $crate::desktop::files::data_location,
            $($command),*
        ]
    };
}

/// `tauri::generate_handler!` with Keel's commands (those of the enabled features) and the app's own:
/// `keel::generate_handler![]`, or `keel::generate_handler![my_command, …]`. An app's own
/// `tauri::generate_handler!` would replace Keel's commands (a builder has one handler).
#[cfg(feature = "sync")]
#[macro_export]
macro_rules! generate_handler {
    ($($command:path),* $(,)?) => {
        ::tauri::generate_handler![
            $crate::desktop::files::read_file,
            $crate::desktop::files::write_file,
            $crate::desktop::files::file_exists,
            $crate::desktop::files::data_location,
            $crate::sync::sync_start,
            $crate::sync::sync_set_enabled,
            $crate::sync::sync_pairing_start,
            $crate::sync::sync_pairing_stop,
            $crate::sync::sync_phones,
            $crate::sync::sync_forget,
            $crate::sync::sync_rename,
            $crate::sync::sync_send,
            $crate::sync::sync_close,
            $crate::sync::sync_pcs,
            $crate::sync::sync_pc_pair,
            $crate::sync::sync_pc_pair_confirm,
            $crate::sync::sync_pc_pair_cancel,
            $crate::sync::sync_pc_pairing_allowed,
            $crate::sync::sync_forget_pc,
            $($command),*
        ]
    };
}
