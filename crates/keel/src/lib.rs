//! The Rust side the apps share: the Tauri desktop shell (`desktop`: single instance, the file
//! commands, portable mode, the main window), the transport and pairing of sync (`sync`: phones
//! over WebRTC, other PCs over TLS), and updates from the app's releases (`updater`). Everything app-specific comes in as a literal [`Config`].
//!
//! The commands keep the names Keel's TypeScript side (keel/desktop, keel/sync) invokes them by:
//! they are plain app commands, registered by [`generate_handler!`] in the app's own handler.

#[cfg(feature = "desktop")]
pub mod desktop;
#[cfg(feature = "sync")]
pub mod sync;
#[cfg(feature = "updater")]
pub mod updater;
/// Uninstalling the app from within
#[cfg(feature = "updater")]
pub mod uninstall;
/// For Keel's own desktop app: the installed apps and their sync state
#[cfg(feature = "manager")]
pub mod manager;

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
#[cfg(feature = "desktop")]
#[macro_export]
macro_rules! generate_handler {
    ($($command:path),* $(,)?) => {
        $crate::__sync_commands!(
            [
                $crate::desktop::files::read_file,
                $crate::desktop::files::read_file_bytes,
                $crate::desktop::files::write_file,
                $crate::desktop::files::write_file_bytes,
                $crate::desktop::files::file_exists,
                $crate::desktop::files::data_location,
                $crate::desktop::log_buffer::keel_log,
                $crate::desktop::settings::keel_settings_read,
                $crate::desktop::settings::keel_settings_write,
                $crate::desktop::store::workspace_open,
                $crate::desktop::store::workspace_read,
                $crate::desktop::store::workspace_commit,
            ]
            [$($command),*]
        )
    };
}

// The commands of each feature, added in turn (each macro is defined once with its feature and
// once without, which passes the list on), so `generate_handler!` has one definition.

#[cfg(feature = "sync")]
#[doc(hidden)]
#[macro_export]
macro_rules! __sync_commands {
    ([$($keel:path,)*] [$($command:path),*]) => {
        $crate::__updater_commands!(
            [
                $($keel,)*
                $crate::sync::sync_start,
                $crate::sync::sync_set_enabled,
                $crate::sync::sync_pairing_start,
                $crate::sync::sync_pairing_stop,
                $crate::sync::sync_phones,
                $crate::sync::sync_forget,
                $crate::sync::sync_rename,
                $crate::sync::sync_set_dataset,
                $crate::sync::sync_set_profiles,
                $crate::sync::sync_send,
                $crate::sync::sync_close,
                $crate::sync::sync_pcs,
                $crate::sync::sync_pc_pair,
                $crate::sync::sync_pc_pair_confirm,
                $crate::sync::sync_pc_pair_cancel,
                $crate::sync::sync_pc_pairing_allowed,
                $crate::sync::sync_forget_pc,
                $crate::sync::sync_pc_answer,
                $crate::sync::sync_pc_ask_again,
                $crate::sync::sync_phone_answer,
                $crate::sync::sync_pc_address_set,
                $crate::sync::sync_pc_address_remove,
                $crate::sync::sync_pc_address_put,
                $crate::sync::sync_retry,
                $crate::sync::sync_pc_addresses_order,
                $crate::sync::sync_blocked,
                $crate::sync::sync_unblock,
                $crate::sync::sync_set_refuse_requests,
                $crate::sync::sync_set_startup,
                $crate::sync::local::keel_local_send,
                $crate::sync::local::keel_local_linked,
            ]
            [$($command),*]
        )
    };
}

#[cfg(all(feature = "desktop", not(feature = "sync")))]
#[doc(hidden)]
#[macro_export]
macro_rules! __sync_commands {
    ([$($keel:path,)*] [$($command:path),*]) => {
        $crate::__updater_commands!([$($keel,)*] [$($command),*])
    };
}

#[cfg(feature = "updater")]
#[doc(hidden)]
#[macro_export]
macro_rules! __updater_commands {
    ([$($keel:path,)*] [$($command:path),*]) => {
        ::tauri::generate_handler![
            $($keel,)*
            $crate::updater::updater_status,
            $crate::updater::updater_check,
            $crate::updater::updater_download,
            $crate::updater::updater_install,
            $crate::updater::updater_install_on_exit,
            $crate::updater::updater_open_page,
            $crate::uninstall::updater_uninstall,
            $($command),*
        ]
    };
}

#[cfg(all(feature = "desktop", not(feature = "updater")))]
#[doc(hidden)]
#[macro_export]
macro_rules! __updater_commands {
    ([$($keel:path,)*] [$($command:path),*]) => {
        ::tauri::generate_handler![$($keel,)* $($command),*]
    };
}
