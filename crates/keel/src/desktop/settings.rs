//! `keel-settings.json` in the app's data folder: the settings that are Keel's rather than the
//! app's (the Updates choice, the backup file), kept where Keel's desktop app can read and change
//! them while the app is closed. The page owns the format (keel/settings' `KeelSettings`): a JSON
//! object, unknown fields kept by every writer.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use super::data_dir::DataDir;

pub const SETTINGS_FILE: &str = "keel-settings.json";

pub fn settings_path(dir: &Path) -> PathBuf {
    dir.join(SETTINGS_FILE)
}

/// The file's object (None: there's none yet). A file that isn't a JSON object is an error.
pub fn read(dir: &Path) -> Result<Option<serde_json::Map<String, serde_json::Value>>, String> {
    let path = settings_path(dir);
    match std::fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(serde_json::Value::Object(map)) => Ok(Some(map)),
            _ => Err(format!("{} is damaged.", path.display())),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Can't read {}: {e}", path.display())),
    }
}

/// Writes the object (whole or not at all)
pub fn write(dir: &Path, settings: &serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
    let path = settings_path(dir);
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    super::write_atomic(&path, text.as_bytes()).map_err(|e| format!("Can't save {}: {e}", path.display()))
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.try_state::<DataDir>().ok_or("The data folder isn't known.")?.path.clone())
}

/// The app's Keel settings as text (null: none yet)
#[tauri::command(async)]
pub fn keel_settings_read(app: AppHandle) -> Result<Option<String>, String> {
    Ok(read(&data_dir(&app)?)?.map(|map| serde_json::Value::Object(map).to_string()))
}

/// Saves the app's Keel settings (a JSON object)
#[tauri::command(async)]
pub fn keel_settings_write(app: AppHandle, text: String) -> Result<(), String> {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Err("Those settings aren't valid.".into());
    };
    write(&data_dir(&app)?, &map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn none_then_written_then_read_back_and_a_damaged_file_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read(dir.path()).unwrap(), None);
        let mut map = serde_json::Map::new();
        map.insert("updates".into(), "ask".into());
        map.insert("future".into(), serde_json::json!({ "x": 1 }));
        write(dir.path(), &map).unwrap();
        assert_eq!(read(dir.path()).unwrap(), Some(map));
        std::fs::write(settings_path(dir.path()), "[1]").unwrap();
        assert!(read(dir.path()).is_err());
    }
}
