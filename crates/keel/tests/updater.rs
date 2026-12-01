//! Keel's updater against Tauri's updater plugin, as a release serves it: a `latest.json` with
//! Keel's Linux entry (`linux-x86_64-installer`) and the Windows one, the installer script signed by
//! `tauri signer sign --app-version` (fixtures/updater: a throwaway test key; its public key is
//! `test.key.pub`), served over HTTP from here. Runs in a mock Tauri app.
#![cfg(all(feature = "updater", target_os = "linux", target_arch = "x86_64"))]

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::Arc;

use std::time::Duration;

use keel::updater::{check, download, run_linux_installer, status, take_downloaded, Found};
use serde_json::json;
use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};
use tauri::App;

const SCRIPT: &[u8] = include_bytes!("fixtures/updater/test-install.sh");
const SIGNATURE: &str = include_str!("fixtures/updater/test-install.sh.sig");
const PUBKEY: &str = include_str!("fixtures/updater/test.key.pub");
/// The version the fixture's signature was made for
const SIGNED_VERSION: &str = "2026.1130.7";
const PAGE: &str = "https://github.com/Matze64x/Test/releases/tag/v2026.1130.7";

type Files = Vec<(&'static str, Vec<u8>)>;

/// Serves the files `files(address)` gives (by name, below the root); returns the server's address.
fn serve(files: impl FnOnce(&str) -> Files) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let files = Arc::new(files(&address));
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let files = files.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let path = line.split(' ').nth(1).unwrap_or_default().to_string();
                // (the rest of the request)
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) <= 2 {
                        break;
                    }
                }
                let found = files.iter().find(|(name, _)| path == format!("/{name}"));
                let (status, body) = match found {
                    Some((_, body)) => ("200 OK", body.clone()),
                    None => ("404 Not Found", Vec::new()),
                };
                let head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
            });
        }
    });
    address
}

fn manifest(address: &str, version: &str, script: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "version": version,
        "display_version": "2026-11-30 abc1234",
        "notes": "Built from abc1234 (web app 2026-11-30 abc1234)",
        "pub_date": "2026-11-30T12:00:00Z",
        "page": PAGE,
        "platforms": {
            "linux-x86_64-installer": { "url": format!("{address}/{script}"), "signature": SIGNATURE },
            "windows-x86_64-nsis": { "url": format!("{address}/Test_x64-setup.exe"), "signature": "unused" },
        },
    }))
    .unwrap()
}

/// A mock app with the updater set up as keel::desktop::setup does (`keel::updater::setup`), reading
/// `latest.json` from `address` (the GitHub endpoint after it: the release pages that may open)
fn app(address: &str) -> App<MockRuntime> {
    app_with(Some(json!({
        "pubkey": PUBKEY.trim(),
        "endpoints": [format!("{address}/latest.json"), "https://github.com/Matze64x/Test/releases/latest/download/latest.json"],
        "requireSignedVersion": true,
        // (a debug build: allowed here, refused in a release build)
        "dangerousInsecureTransportProtocol": true,
    })))
}

fn app_with(config: Option<serde_json::Value>) -> App<MockRuntime> {
    let mut context = mock_context(noop_assets());
    if let Some(config) = config {
        context.config_mut().plugins.0.insert("updater".into(), config);
    }
    let app = mock_builder().build(context).unwrap();
    // (as at the app's setup, which a mock app only runs in its event loop)
    keel::updater::setup(app.handle()).unwrap();
    app
}

#[test]
fn checks_downloads_verifies_and_runs_the_linux_installer() {
    let address = serve_manifest(SIGNED_VERSION, SCRIPT);
    let app = app(&address);
    let handle = app.handle().clone();

    let found = tauri::async_runtime::block_on(check(&handle)).unwrap();
    assert_eq!(
        found,
        Some(Found {
            version: SIGNED_VERSION.into(),
            display: Some("2026-11-30 abc1234".into()),
            notes: Some("Built from abc1234 (web app 2026-11-30 abc1234)".into()),
            date: Some("2026-11-30T12:00:00Z".into()),
            page: Some(PAGE.into()),
        })
    );
    // nothing downloaded yet
    assert!(take_downloaded(&handle).is_none());
    tauri::async_runtime::block_on(download(&handle)).unwrap();
    let (update, package) = take_downloaded(&handle).unwrap();
    assert_eq!(update.version, SIGNED_VERSION);
    assert_eq!(package, SCRIPT);
    // taken out: installed once
    assert!(take_downloaded(&handle).is_none());

    let dir = tempfile::tempdir().unwrap();
    run_linux_installer(&package, dir.path(), Duration::from_secs(60)).unwrap();
    assert_eq!(std::fs::read(dir.path().join("installed.sh")).unwrap(), SCRIPT);
}

/// A release: `latest.json` announcing `version`, and `package` as the Linux installer
fn serve_manifest(version: &'static str, package: &'static [u8]) -> String {
    serve(|address| vec![("latest.json", manifest(address, version, "test-install.sh")), ("test-install.sh", package.to_vec())])
}

#[test]
fn a_changed_package_is_refused() {
    let tampered: &'static [u8] = [SCRIPT, b"echo changed\n"].concat().leak();
    let address = serve_manifest(SIGNED_VERSION, tampered);
    let app = app(&address);
    let handle = app.handle().clone();
    assert!(tauri::async_runtime::block_on(check(&handle)).unwrap().is_some());
    let error = tauri::async_runtime::block_on(download(&handle)).unwrap_err();
    assert!(error.starts_with("Can’t download the update:"), "{error}");
    assert!(take_downloaded(&handle).is_none());
}

#[test]
fn a_signature_for_another_version_is_refused() {
    // (requireSignedVersion: a manifest pairing a newer version with an older package)
    let address = serve_manifest("2026.1201.8", SCRIPT);
    let app = app(&address);
    let handle = app.handle().clone();
    assert!(tauri::async_runtime::block_on(check(&handle)).unwrap().is_some());
    assert!(tauri::async_runtime::block_on(download(&handle)).is_err());
    assert!(take_downloaded(&handle).is_none());
}

#[test]
fn not_newer_is_no_update() {
    // (the mock app is 0.1.0)
    let address = serve_manifest("0.1.0", SCRIPT);
    let app = app(&address);
    let handle = app.handle().clone();
    assert_eq!(tauri::async_runtime::block_on(check(&handle)).unwrap(), None);
    assert!(tauri::async_runtime::block_on(download(&handle)).is_err());
}

#[test]
fn unreachable_is_an_error() {
    let address = serve(|_| vec![]);
    let app = app(&address);
    let error = tauri::async_runtime::block_on(check(app.handle())).unwrap_err();
    assert!(error.starts_with("Can’t check for updates:"), "{error}");
}

#[test]
fn without_a_sound_configuration_updates_are_off_and_the_app_starts() {
    // (no plugins.updater: Tauri's updater plugin alone would fail the app's start)
    let app = app_with(None);
    let problem = "Updates are switched off: tauri.conf.json’s plugins.updater is missing.";
    assert_eq!(status(app.handle()).problem.as_deref(), Some(problem));
    assert_eq!(tauri::async_runtime::block_on(check(app.handle())).unwrap_err(), problem);

    let app = app_with(Some(json!({ "pubkey": PUBKEY.trim(), "endpoints": ["https://github.com/Matze64x/Test/releases/latest/download/latest.json"] })));
    let error = tauri::async_runtime::block_on(check(app.handle())).unwrap_err();
    assert!(error.contains("requireSignedVersion"), "{error}");
}
