#!/bin/sh
# Packs the portable Linux version after `npm run tauri build`: the program plus an empty
# `Keel-data` folder next to it, which makes the app keep all its data there (see
# Keel's crate, `keel::desktop`). It uses the system's WebKitGTK 4.1 (package webkit2gtk-4.1 on Arch,
# libwebkit2gtk-4.1-0 on Debian/Ubuntu). Writes src-tauri/target/release/bundle/portable/*.tar.gz.
set -eu
cd "$(dirname "$0")/.."
version=$(node -p "require('./src-tauri/tauri.conf.json').version")
bundle=src-tauri/target/release/bundle
name="Keel_${version}_amd64-portable"
rm -rf "$bundle/portable/$name"
mkdir -p "$bundle/portable/$name/Keel-data"
cp src-tauri/target/release/keel "$bundle/portable/$name/Keel"
cp scripts/portable-readme.txt "$bundle/portable/$name/Keel-data/README.txt"
tar --owner=0 --group=0 --numeric-owner -czf "$bundle/portable/$name.tar.gz" -C "$bundle/portable" "$name"
echo "$bundle/portable/$name.tar.gz"
