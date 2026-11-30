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

npm 12 refuses git dependencies by default: commit an `.npmrc` with `allow-git=root` (only the
project's own git dependencies; also needed for `npm ci` in CI).

After changing the pin, restart a running dev server with `vite --force`: it may still serve the old
Keel (e.g. "doesn't provide an export named …").

Every module has its own entry point (`keel/<module>`), so an app takes only what it uses.

## Modules

### `keel/updates`: updates of the installed web app

The app runs from the copy its service worker keeps on the device and asks the server for
`version.json` to see whether a newer version is out. With automatic updates the new version
installs in the background and takes over when the app goes to the background (never while a
dialog is open); otherwise the service worker refuses to install it until the user taps "Update".
The desktop app (Tauri) and the dev server do nothing.

The app needs `vite-plugin-pwa`, `svelte` and `vite`. In `vite.config.ts`:

```ts
import { appVersion, pwaOptions } from 'keel/updates/vite';

plugins: [
  svelte(),
  // __APP_VERSION__ and version.json, from git; env APP_VERSION replaces it, APP_VERSION_SUFFIX is
  // appended. Also keeps Keel out of the dev server's pre-bundling (optimizeDeps.exclude).
  appVersion('APP'),
  // the service worker src/sw/sw.ts, no service worker in the desktop app, and never version.json
  // in the precache (the update check would be answered from the cache)
  VitePWA(pwaOptions({ manifest: { name: 'App', /* … */ } })),
],
```

The service worker (`src/sw/sw.ts`):

```ts
import { startServiceWorker } from 'keel/updates/sw';
startServiceWorker({ policyKey: POLICY_KEY });
```

The page:

```ts
import { APP_VERSION, Updates } from 'keel/updates';

export const updates = new Updates({
  // the same as the service worker's (keep it in one small module both import). Never change it:
  // an app moving to Keel keeps its old key, or the installed version finds no policy and installs
  // the next one without asking
  policyKey: POLICY_KEY,
  isAutomatic: () => settings.updates === 'auto',
  setAutomatic: (auto) => (settings.updates = auto ? 'auto' : 'ask'),
});
// when the app starts; `settled` waits until all changes are saved (the update reloads the page)
const stop = await updates.start(() => workspace.settled());
```

Type checking: the page's tsconfig needs the types `vite/client` and `vite-plugin-pwa/client`; the
service worker's needs the lib `WebWorker` and the types `vite-plugin-pwa/client`. Use
`APP_VERSION`: `__APP_VERSION__` is only declared inside Keel. `idb-keyval` and `workbox-*` come
with Keel.

The app is expected to use native `<dialog>` elements for anything being edited: an automatic
update never switches while one is open. Messages (`failure`) are in English.

`updates` has `supported`, `available`, `busy`, `updating`, `checked` and `failure` (reactive), and
`check()`, `apply()` and `setAutomatic(auto)`.

For e2e tests, `keel-update-server <port> <base> <dir>` serves two published builds
(`<dir>/first`, `<dir>/next`) and switches between them on request; `keel/test/playwright` starts
it. See `src/updates/update-server.mjs` and Keel's own `tests/e2e/updates.spec.ts`.

### `keel/ui`: UI basics

```ts
import { attempt, errorMessage, Modal, NoticeMessage, Notices, notices, Segmented, SelectableList, ShortcutHelp, shortcuts, touchFirst } from 'keel/ui';
```

The parts work together (Modal counts open dialogs in `shortcuts`, ShortcutHelp lists `shortcuts`,
`showError` writes to `notices`): switch an app's own copies over all at once, not one by one.
Also exported: `INFO_MS`, `UNDO_MS`, `displayKeys`, the classes `NoticeList` and `ShortcutRegistry`,
and the types `Notice` and `Shortcut`.

- `notices`: messages floating at the bottom. `info(text, undo?)` (one at a time, goes away by
  itself; one offering undo stays longer), `error(text)` (stays until dismissed, each text once),
  `clearInfo()`, `dismiss(id)`, and the reactive `list` the app renders. `showError` for `attempt`.
- `attempt(notify, action)`: runs a change and shows a failure ("Couldn't save: …") instead of losing
  it. `errorMessage(e)`: a readable message for anything thrown (Tauri rejects with strings).
- `shortcuts`: one registry that handles the keys and feeds the help, so the help lists exactly
  what works. Register with `shortcuts.add([...])` in an effect (it returns the removal), handle with
  `<svelte:window onkeydown={shortcuts.handle} />`, show `<ShortcutHelp>` while `shortcuts.helpOpen`.
  Keys like `n`, `?`, `Mod+Enter` (Ctrl, or ⌘ on Apple devices), sequences like `g t`; see `Shortcut`.
- `touchFirst`: the device is used by touch (hints speak of tapping, keyboard help is left out).
- `<Modal title onclose wide? closeButton? style?>`: a modal `<dialog>`: traps the focus, closes on
  Escape, returns the focus; while open only `inDialog` shortcuts apply; Enter in a dropdown submits
  the dialog's form. Full screen on phones. `style` e.g. sets another `--accent`.
- `<Segmented label bind:value options>`: a few options side by side (a radio group).
- `<SelectableList items key bind:selected label active group itemName onopen row empty>`: a
  keyboard-operated list (listbox): j/k, arrows, PageUp/PageDown, Home/End move the selection (as
  shortcuts, listed in the help under `group`); only the rows near the screen are rendered, so
  thousands stay fast. Options: `open` (`'click'`: a click or tap opens a row; `'double-click'`: a
  double click, or a tap on a touch screen), `shared` (`'first'`/`'other'`: several lists in one
  view, keys go to the focused one), `showSelection`, `selectionBar` (false: the selected row only tinted, no bar on its left), `cards`, `bind:element`, `topInset` (where
  the visible part of the page starts, below a sticky header; default: below the page's first
  `<header>`). `focus()` (on the component) puts the focus into the list without scrolling.

- `<Notices position? undo?>`: renders `notices`, floating at the bottom (`position: 'top'`: over
  the header, e.g. while the bottom of the screen is the app's), so a message never shifts the
  page. The app's own messages (a new version, a failed backup, …) go in as children, as
  `<NoticeMessage error? ondismiss>text{#snippet actions()}<button class="link">…</button>{/snippet}</NoticeMessage>`.
  `undo: { available, run, keys? }` shows Undo on notices offering it (with its keys, e.g.
  `'Mod+z'`, where there's a keyboard).
- `preventPinchZoom()`: for mobile-first apps (see below), once at start.
- `stopTouchDefaults` (`{@attach stopTouchDefaults}`): no iOS text selection, Look Up or magnifier
  while a finger presses or drags on the element; for elements handled with pointer events (the
  click that would follow doesn't come).

The components use the app's CSS variables: `--surface`, `--text`, `--muted`, `--border`,
`--control-border`, `--accent`, `--accent-soft`, `--negative`, `--focus` (else `--accent`) and `--tap` (the least
height of something to tap, else 2.25rem, the apps' desktop value). Buttons inside them get their
look from the app's CSS (e.g. `.primary`). Texts are in English.

### `keel/ui/*.css`: the base stylesheet and the two profiles

Some apps are mobile-first (the phone's home screen app), some desktop-first; both are first-class.
In the app's `main.ts`, before its own CSS:

```ts
import 'keel/ui/base.css';
import 'keel/ui/mobile-first.css'; // or 'keel/ui/desktop-first.css'
import './app.css'; // the app's colors and its own styles
```

- `base.css`, for every app: `--tap` (2.25rem, 2.75rem on touch screens; the app doesn't set it
  itself, or its value would win on touch screens too), box-sizing, the body,
  buttons (`.primary`, `.danger`, hover only where a pointer hovers), fields, the on/off switch
  (`input[type=checkbox][role=switch]`), a dialog's button rows (`.buttons .item-actions` /
  `.main-actions`), `kbd`, `.muted`, and "an app, not a page" (no text selection except in fields
  and `.copyable`).
- `mobile-first.css`: no scroll bars, no pinch or double-tap zoom (with `preventPinchZoom()` and
  the viewport `width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no,
  viewport-fit=cover`, for iOS).
- `desktop-first.css`: scroll bars stay, pinch zoom works; double-tap zoom is off.

The app defines the colors, light and dark: `--bg`, `--surface`, `--text`, `--muted`, `--border`,
`--control-border`, `--accent`, `--accent-text`, `--accent-soft`, `--focus` (optional: else
`--accent`), `--negative`.

### `keel/desktop`: files in the desktop app and the browser

The TypeScript half of the desktop app's files; the Rust half (commands `read_file`, `write_file`
(atomic), `file_exists`, `data_location`, and Tauri's dialog plugin) stays the app's. The Tauri
modules (`@tauri-apps/api`, `@tauri-apps/plugin-dialog`, which the app has) are loaded on demand,
only in the desktop app.

```ts
import { DesktopFiles, dataLocation, fileNameOf, isDesktop, onWindowClose, readFile, requestPersistentStorage, saveFile, writeFile } from 'keel/desktop';

// the app's files in the dialogs, e.g. in its lib/desktop.ts
export const files = new DesktopFiles({ fileTypeName: 'Discipline file', backupFileName: 'discipline-backup.json' });
const path = await files.chooseFileToSave('Back up to', settings.backupPath ?? (await files.suggestedBackupPath()));
```

- `DesktopFiles({ fileTypeName, backupFileName, extension? })` (extension default `json`):
  `chooseExistingFile(title)`, `chooseFileToSave(title, defaultPath)` (adds the extension to a name
  typed without it, and then asks "<name> already exists. Replace it?" itself), and
  `suggestedBackupPath()` (in the Documents folder: a bare name would mean the folder the app was
  started from).
- `isDesktop`, `readFile(path)`, `writeFile(path, text)`, `fileExists(path)`, `dataLocation()`
  (`{ path, portable }`), `onWindowClose(beforeClose)` (waits for it at most 5 s, then closes),
  `fileNameOf(path)`. Failures are `Error`s with Tauri's message.
- Browser: `saveFile(text, fileName, type?)` hands a file to the user: the share sheet on touch
  screens ("Save to Files" on iOS), else a download; false if the share sheet was cancelled. Call it
  right from the click (no await before it). `requestPersistentStorage()` asks the browser not to
  evict the data.

### `keel/workspace`: the app's data in the browser storage

The working copy in IndexedDB (also in the desktop app, whose window is a browser engine): every
change is saved before it's shown, one at a time; undo/redo; import (planned, applied, undone) and
export; the desktop app's backup file (a few seconds after each change and when the window closes);
clearing; other tabs (a save tells them to reload; a tab whose save comes after another tab's
reloads and applies its change again); the peers' bases for sync, saved in one transaction with the
working copy (`SyncStore`).

The app subclasses `Workspace` with its data format, keys and names, in its own
`lib/workspace.svelte.ts`, so its screens keep importing `Workspace` and `ImportCandidate` from there:

```ts
import { Workspace as KeelWorkspace, type ImportCandidate as KeelImportCandidate } from 'keel/workspace';
import { files } from './desktop';
import { settings } from './settings.svelte';

export class Workspace extends KeelWorkspace<DisciplineData, ImportPlan, UtcSeconds> {
  constructor() {
    super({
      format: {
        empty: EMPTY_DATA,
        parse: parseDiscipline,
        serialize: serializeDiscipline,
        // the stored data was written by a newer version: an update helps, clearing would lose it
        isNewer: (errors) => errors[0]?.path === 'version' && errors[0].message.includes('newer version'),
        planImport, // core/sync.ts
        // nothing worth backing up (the backup keeps the last data instead)
        isEmpty: (d) => d.habits.length + d.entries.length === 0,
        // what clearing keeps (null: the data couldn't be read); default: `empty`
        cleared: (d) => (d && d.preferences !== EMPTY_DATA.preferences ? { ...EMPTY_DATA, preferences: d.preferences } : EMPTY_DATA),
      },
      // literal keys, as on users' devices: never change or derive them
      storage: { layout: 'single', key: 'discipline-workspace-v1' },
      basePrefix: 'discipline-base-v1:',
      channel: 'discipline-workspace',
      hash: hashText,
      now: nowUtcSeconds,
      defaultFileName: 'discipline.json',
      files, // keel/desktop's DesktopFiles; dialogs titled "Import a Discipline file"
      backupPath: { get: () => settings.backupPath, set: (path) => (settings.backupPath = path) },
    });
  }
}

export type ImportCandidate = KeelImportCandidate<DisciplineData, ImportPlan>;
```

With each record under its own key (a change writes only the records that changed):

```ts
storage: {
  layout: 'records',
  headKey: 'cogito-workspace-v2',     // { withoutGames: text, fileName, revision }
  headTextField: 'withoutGames',
  recordPrefix: 'cogito-game-v2:',    // + id → the record's line
  beforeImportKey: 'cogito-before-import-v2',
  legacyKey: 'cogito-workspace-v1',   // optional: an older single value, read once
  records: (d) => d.games,
  recordText: gameToJson,
  textWithoutRecords: serializeWithoutGames,
  textWithRecords: withGames,
  // else everything is written anew once (record lines of an older format would read differently)
  isCurrentFormat: (text) => text.startsWith(`{\n\t"version": ${FORMAT_VERSION},`),
},
```

The data must be immutable, and a change must keep the unchanged objects: the workspace compares by
identity (whether something changed, what undo still applies to, which records to write, what the
backup has). All apps on one origin share idb-keyval's default store: every key and prefix must be
the app's own (an empty one is refused); nothing outside them is ever deleted.

Moving an app to it: the options carry the app's existing keys, literally (they're on users'
devices). Keep an e2e test in the app that seeds its stored keys (workspace, records, before import,
a base) and loads them: a typo in a key reads as lost data. Delete the app's own `storage.ts`,
`files.ts` and the copied parts of `desktop.ts` (a leftover module-level BroadcastChannel would be a
second one with the same name). The subclass must not redeclare the reactive fields below (an own
field hides them, and they stop being reactive); its own `$state` needs a `.svelte.ts` file.

Options also: `backupDelayMs` (3000), `undoDepth` (50).

The workspace (reactive: `ready`, `unreadable`, `revision`, `backupError`, `data`, `fileName`,
`canUndoImport`, `undoLabel`, `redoLabel`; and `isDesktop`):

- `start()` (loads, watches the other tabs, the desktop app's window closing; returns the stop
  function; throws if the data can't be loaded: `unreadable` says clearing is the way out, i.e. it
  isn't from a newer version), `load()`, `settled()` (for `keel/updates`' `start`).
- `edit(label, (data, now) => data, { undoable? })`, `undo()`, `redo()` (the label, or null).
- `planImport(fileName, text)` → `ImportCandidate` (`ok` with `plan` and `warnings`, or `errors`),
  `chooseImport()` (desktop), `applyImport(candidate)` (refused if the data changed since),
  `undoImport()`, `exportFile()` (call right from the click).
- `setBackupPath(path | null)`, `backupNow()`, `flushBackup()`.
- `clear()`: no undo; forgets every peer's base (only while sync is off); the backup file keeps
  the last data. If the data was `unreadable`, the app reloads the page afterwards.
- Sync (`SyncStore`): `current()`, `transact(peer, change)`, `onChange(listener)`, `forgetPeer(peer)`.

Messages (thrown, in English): "The data stored in this browser can't be read (…)."
(`UnreadableDataError`), "Another tab changed the data at the same time. Please try again."
(`StaleWorkspaceError`, after 3 tries), "Your data changed in the meantime. Please try again.", "The
file wasn't written: it wouldn't read back correctly. Please report this."

### `keel/test/playwright`: the end-to-end test setup

The whole Playwright config, in `playwright.config.ts`:

```ts
import { defineConfig } from '@playwright/test';
import { e2eConfig } from 'keel/test/playwright';

export default defineConfig(e2eConfig({ name: 'App', envPrefix: 'APP', port: 5410 }));
```

- Tests in `tests/e2e`, in Firefox and in WebKit as on the iPhone (projects `firefox`, `iphone`).
- Servers: the dev server, the build as published below `/<name>/` (in `dist-pages`, which the
  publish workflow uploads), and two published versions for the update tests (`dist-update`).
- Ports from the app's own range, so the apps' tests can run at the same time: `port` the dev
  server, +1 the published build, +8 / +9 the update servers. Ranges: Discipline 5410,
  CashGuard 5420, Cogito 5430, Clavile 5440, Keel 5450.
- 4 workers on a developer's machine (the apps' runs may overlap), Playwright's default in CI;
  `E2E_WORKERS=<n>` overrides it.
- A test finds the servers with `e2eUrls(testInfo)`: `published` (the published build's URL),
  `updateServer` (this project's update server), `base`. `e2ePorts(port)` gives the ports.
- More servers, projects or options: `defineConfig(e2eConfig({ … }), { webServer: …, projects: […] })`
  (Playwright adds the servers and merges `use` and projects by name). Options `viteConfig` (a Vite
  config file other than the default) and `root` (the Vite root, if not the app's folder) are for
  apps laid out differently, like Keel's demo.

Run the tests in Docker, in Microsoft's Playwright image (as in CI, so both render alike):
`keel-test-e2e <envPrefix> [playwright arguments]`, e.g. in `package.json`
`"test:e2e": "keel-test-e2e APP"`, and in the CI workflow `npx keel-test-e2e APP`. It runs in the
app's folder (npm's, also from a subfolder), passes `CI`, `E2E_WORKERS` and the app's version
(`<envPrefix>_VERSION`: the image may have no git) into the container, and sets
`<envPrefix>_IN_CONTAINER=1`.

## GitHub workflows

Reusable workflows for the apps, pinned to the same Keel commit as `package.json` (bump both
together: the workflow runs `keel-test-e2e` from the app's `node_modules`). `<commit>` is the full
40-character hash; GitHub doesn't resolve a short one. The app's `.github/workflows/test-and-publish.yml`:

```yaml
# Tests the app on pushes to master and publishes it to GitHub Pages if the tests pass
# (Keel's app-test-and-publish.yml). One-time setup: Settings -> Pages -> Source: "GitHub Actions".
name: Test and publish
on:
  push:
    branches: [master]
  workflow_dispatch:
# one after the other, so a deployment is never cut off by a newer push
concurrency:
  group: ${{ github.workflow }}
  cancel-in-progress: false
jobs:
  app:
    uses: Matze64x/Keel/.github/workflows/app-test-and-publish.yml@<commit>
    with:
      env-prefix: APP
    permissions:
      contents: read
      pages: write
      id-token: write
```

Jobs: the web app (check, unit tests, `keel-test-e2e`), the desktop app (build, `cargo test`,
`cargo clippy`), and publishing `dist-pages` (on master, after the web app's tests only).

The app's `.github/workflows/desktop-builds.yml` (by hand, from the Actions tab):

```yaml
name: Desktop builds
on:
  workflow_dispatch:
jobs:
  app:
    uses: Matze64x/Keel/.github/workflows/app-desktop-builds.yml@<commit>
    with:
      name: App
    permissions:
      contents: read
```

Linux (installer script, .deb, portable .tar.gz) and Windows (installer, portable .zip) packages as
artifacts; see the workflow's header. Needs the app's `scripts/desktop.sh packages` and
`scripts/portable-readme.txt`; the Windows program is `src-tauri/target/release/<name in lower case>.exe`.

## Developing

```sh
npm install
npm run test:all   # type check, unit tests, e2e tests (in Docker) against the demo app
npm run demo       # the demo app (demo/), which uses the modules as an app does
```

The same runs on every push (`.github/workflows/test.yml`).
