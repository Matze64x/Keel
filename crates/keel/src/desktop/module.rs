//! The app's Keel module (keel/module: its merge logic, built into the app as `keel-module.js` by
//! `keel/module/vite`), written into its data folder at every start, where Keel's desktop app loads
//! it to sync the app's data while the app is closed. Written only when it changed; an app built
//! without one writes nothing (and leaves an older one: Keel checks the module's shape).

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Runtime};

pub const MODULE_FILE: &str = "keel-module.js";

pub fn module_path(dir: &Path) -> PathBuf {
    dir.join(MODULE_FILE)
}

/// Writes `module` into the data folder unless it's there already. Returns whether it wrote.
pub fn write(dir: &Path, module: &[u8]) -> std::io::Result<bool> {
    let path = module_path(dir);
    if std::fs::read(&path).is_ok_and(|old| old == module) {
        return Ok(false);
    }
    super::write_atomic(&path, module)?;
    Ok(true)
}

/// Whether `bytes` are a built Keel module. Tauri answers a missing asset with index.html (with
/// the mime type of the path asked for, so that says nothing): HTML isn't one.
pub fn is_module(bytes: &[u8]) -> bool {
    let start = bytes.iter().position(|b| !b.is_ascii_whitespace()).map_or(&[][..], |i| &bytes[i..]);
    !start.starts_with(b"<") && bytes.windows(b"keelModule".len()).any(|w| w == b"keelModule")
}

/// The module in the app's build (None: the app has none)
pub fn bundled<R: Runtime>(app: &AppHandle<R>) -> Option<Vec<u8>> {
    let asset = app.asset_resolver().get(MODULE_FILE.into())?;
    is_module(&asset.bytes).then_some(asset.bytes)
}

/// At the start: the bundled module into the data folder (a failure is logged, the app runs on)
pub fn setup<R: Runtime>(app: &AppHandle<R>, dir: &Path) {
    // (`tauri dev` reads the build folder from disk: whatever an old build left there)
    if tauri::is_dev() {
        return;
    }
    let Some(module) = bundled(app) else {
        log::info!("No Keel module in this build: Keel's desktop app can't sync the data while the app is closed");
        return;
    };
    match write(dir, &module) {
        Ok(true) => log::info!("Wrote the Keel module ({} bytes)", module.len()),
        Ok(false) => {}
        Err(e) => log::warn!("Can't write {}: {e}", module_path(dir).display()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn written_once_then_only_when_it_changed() {
        let dir = tempfile::tempdir().unwrap();
        assert!(write(dir.path(), b"export default 1").unwrap());
        assert!(!write(dir.path(), b"export default 1").unwrap());
        assert!(write(dir.path(), b"export default 2").unwrap());
        assert_eq!(std::fs::read(module_path(dir.path())).unwrap(), b"export default 2");
    }

    #[test]
    fn index_html_is_no_module() {
        assert!(is_module(b"var x = { keelModule: 1 };\nexport { x as default };"));
        assert!(!is_module(b"\n  <!doctype html><html><script>keelModule</script>"));
        assert!(!is_module(b"export default 1"));
    }
}
