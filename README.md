# Keel

Shared infrastructure for a small family of apps (Svelte 5 + TypeScript + Vite PWAs with a Tauri 2
desktop app). Keel holds only code the apps can use as is: everything app-specific (names, storage
keys, ports, the data itself) comes in as parameters or hooks.

## Using it

Keel ships TypeScript and Svelte source, no build step: the app's Vite compiles it. Pin a commit:

```jsonc
// package.json
"dependencies": { "keel": "github:Matze64x/Keel#<commit>" }
```

```toml
# Cargo.toml (Rust parts)
keel = { git = "https://github.com/Matze64x/Keel", rev = "<commit>" }
```

Every module has its own entry point (`keel/<module>`), so an app takes only what it uses.

## Developing

```sh
npm install
npm run test:all   # type check and unit tests
```
