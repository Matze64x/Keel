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
The dev server does nothing. The desktop app (Tauri) updates from the app's GitHub releases instead,
through the same `Updates` (see "Desktop updates" below); without the Rust crate's `updater` it
does nothing.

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
// when the app starts; `settled` waits until all changes are saved (the update reloads the page;
// the desktop app restarts: there it also writes the backup file, see "Desktop updates")
const stop = await updates.start(() => workspace.settled().then(() => workspace.flushBackup()));
```

Type checking: the page's tsconfig needs the types `vite/client` and `vite-plugin-pwa/client`; the
service worker's needs the lib `WebWorker` and the types `vite-plugin-pwa/client`. Use
`APP_VERSION`: `__APP_VERSION__` is only declared inside Keel. `workbox-*` and `jsqr` come
with Keel.

The app is expected to use native `<dialog>` elements for anything being edited: an automatic
update never switches while one is open. Messages (`failure`) are in English.

`updates` has `supported`, `available`, `busy`, `updating`, `checked`, `failure` and `newVersion`
(the version found: its day and commit), and for the desktop app `release` (the installed release's number, not for showing) and `manual` (a copy
that doesn't update itself: "Download" instead of "Update"), all reactive; and `check()`, `apply()`
and `setAutomatic(auto)`.

For e2e tests, `keel-update-server <port> <base> <dir>` serves two published builds
(`<dir>/first`, `<dir>/next`) and switches between them on request; `keel/test/playwright` starts
it. See `src/updates/update-server.mjs` and Keel's own `tests/e2e/updates.spec.ts`.

### `keel/ui`: UI basics

```ts
import { AppHeader, attempt, EmptyState, errorMessage, followTheme, Modal, NoticeMessage, Notices, notices, PageBar, Segmented, SelectableList, ShortcutHelp, shortcuts, ThemeSetting, touchFirst } from 'keel/ui';
```

The parts work together (Modal counts open dialogs in `shortcuts`, ShortcutHelp lists `shortcuts`,
`showError` writes to `notices`): switch an app's own copies over all at once, not one by one.
Also exported: `INFO_MS`, `UNDO_MS`, `displayKeys`, the classes `NoticeList` and `ShortcutRegistry`,
and the types `Notice` and `Shortcut`; for the theme `applyTheme`, `effectiveTheme`, `isThemeChoice`,
`THEME_CHOICES` and the types `Theme`, `ThemeChoice`; `Tab` (AppHeader's tabs).

The app shell, the same in every app (see [The apps' shared look and flows](#the-apps-shared-look-and-flows)):

- `<AppHeader title tabs? current? ontab? focus? tools? onhelp? onsettings settingsKeys? bind:height?>`:
  the top bar: the app's name (or a snippet in its place), its tabs (`{ id, label, badge?, badgeLabel?, keys? }`;
  the current one tinted), then `tools` (a snippet: the sync switch, the screen's buttons), "?" for
  the keyboard shortcuts (with `onhelp`; not on touch screens or below 40rem) and the Settings gear at the far
  right. Sticky, on `--surface`. Up to 40rem wide the tabs get a row of their own; `focus` hides it
  (a screen that fills the phone), and on a phone held sideways (touch, at most 32rem high) the whole
  bar: give such a screen a PageBar ‹ to go back. `height`: the bar's height (0 while hidden), for
  screens that fit what's left.
- `<PageBar title backLabel? onback>{extra}</PageBar>`: the top of a screen below a tab (a lesson,
  a habit's details, a note): ‹ back (labeled "Back", or `backLabel`) at the far left, the title,
  then the screen's own buttons.
- `<EmptyState text action? onaction?>`: what a screen shows while it has nothing: what's missing,
  and a primary button that adds the first one. The text names no key or gesture.
- Theme: `followTheme(() => settings.theme, onapply?)` in `main.ts`, before mounting: sets
  `data-theme` on `<html>` to `'light'` or `'dark'` (the system's for `'auto'`), follows the system's
  changes and the setting's (it reads it in an effect), and sets every `<meta name="theme-color">`
  to the page's `--bg`. The choice (`ThemeChoice`, `'auto' | 'light' | 'dark'`, default `'auto'`)
  is the app's per-device setting, read synchronously (localStorage), so the theme is set before
  the app shows anything. index.html: `<html data-theme="auto">` (until then the page is dark in the
  system's dark mode, not a white flash; a choice that overrides the system applies when main.ts
  runs). Moving the dark colors and calling `followTheme` belong in one change: either alone
  leaves the app without dark mode or with mismatched native controls. `<ThemeSetting bind:value>`: Settings → Appearance (Automatic / Light / Dark and
  what it means). The app's CSS: light colors on `:root`, dark ones on `:root[data-theme='dark']`.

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
- `<Modal title onclose wide? compact? closeButton? style?>`: a modal `<dialog>`: traps the focus, closes on
  Escape, returns the focus; while open only `inDialog` shortcuts apply; Enter in a dropdown submits
  the dialog's form. Full screen on phones, except `compact` (a card up to 22rem wide everywhere: short menus, a
  name prompt, a confirmation). A compact card is centered, so the phone's keyboard may cover its
  buttons: fine for a text prompt (Return submits), not for a numeric field (iOS's decimal pad has
  no Return key, so its Save must stay reachable: keep that dialog full screen). `style` e.g. sets another `--accent`. `closeButton`
  (default true; `false` leaves it out): an × next to the title, labeled "Close": a dialog with its
  own text button "Close" then has two buttons of that name (twice for screen readers, a strict-mode
  clash for `getByRole('button', { name: 'Close' })`), so name that one e.g. "OK".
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
  The new version's notice is shared: `<UpdateNotice {updates} hidden?>` (keel/ui; "New version
  available." with Update while updates wait for it, dismissed for this start, a failed update's
  reason in it; `hidden` e.g. while the app's settings, which offer Update too, are open).
  While a modal `<dialog>` is open (Keel's Modal or the app's own), the `notices` raised since it
  opened show in it (a second list moves into the topmost one), above it and taking clicks (a modal
  makes the rest of the page inert; a popover above it stays inert too). Each goes away by itself or
  has its Dismiss; they float over the dialog's bottom as over the page's, e.g. over its Done button
  on a phone for a few seconds. Older ones, those offering Undo, and the app's own messages (the
  children, e.g. a new version, which stay until acted on) wait outside, behind the dialog, and show
  again when it closes: in it they'd cover its buttons for good. In e2e tests, a
  dialog-scoped `getByRole('status' | 'alert')` now also finds a notice: filter them out, e.g.
  `locator.and(page.locator(':not(.notices *)'))`. One `<Notices>` per app; no transform, filter
  or contain on a dialog (they'd move with it).
  `undo: { available, run, keys? }` shows Undo on notices offering it (with its keys, e.g.
  `'Mod+z'`, where there's a keyboard).
- `preventPinchZoom()`: no pinch zoom on iOS (see `adaptive.css` below), once at start; only acts
  on touch screens.
- `<OpenSourceLicenses />`: a button "Open-source licenses" that shows the app's third-party notices
  (`public/third-party-notices.txt`, see `keel-licenses`) in a dialog; for Settings → App.
- `<UndoImportNotice {workspace}>`: the banner after an import, "Imported." with Undo import, as
  long as it can be undone (until the next change, also after a restart); dismissing it keeps the
  import (`workspace.keepImport()`). Among `<Notices>`' children, so it waits behind an open dialog
  (Settings) and shows when that closes; it replaces an "Undo import" button in Settings. It floats
  over the bottom of the screen while shown: leave room below the last row.
- `stopTouchDefaults` (`{@attach stopTouchDefaults}`): no iOS text selection, Look Up or magnifier
  while a finger presses or drags on the element; for elements handled with pointer events (the
  click that would follow doesn't come).

The components use the app's CSS variables: `--surface`, `--text`, `--muted`, `--border`,
`--control-border`, `--accent`, `--accent-soft`, `--negative`, `--focus` (else `--accent`) and `--tap` (the least
height of something to tap, else 2.25rem, the apps' desktop value). Buttons inside them get their
look from the app's CSS (e.g. `.primary`). Texts are in English.

### `keel/ui/*.css`: the base stylesheet and the device profile

Every app is made fully for the phone and the PC, and adapts to the device it runs on. In the
app's `main.ts`, before its own CSS:

```ts
import 'keel/ui/base.css';
import 'keel/ui/adaptive.css';
import './app.css'; // the app's colors and its own styles
```

- `base.css`, for every app: `--tap` (2.25rem, 2.5rem on touch screens; the app doesn't set it
  itself, or its value would win on touch screens too), box-sizing, the body,
  buttons (`.primary`, `.danger` outlined red, `.primary.danger` filled red for the button that
  confirms a destructive action; hover only where a pointer hovers), fields, the on/off switch
  (`input[type=checkbox][role=switch]`), a dialog's button rows (`.buttons .item-actions` /
  `.main-actions`), `.button-row` (buttons that wrap whole, e.g. Settings → Data), `color-scheme`
  from `data-theme` (and a dark page before `followTheme` runs, in the system's dark mode), `kbd`, `.muted`, and "an app, not a page" (no text selection except in fields
  and `.copyable`).
- `adaptive.css`: on a touch screen no scroll bars, no pinch or double-tap zoom (with
  `preventPinchZoom()` and the viewport `width=device-width, initial-scale=1.0, maximum-scale=1.0,
  user-scalable=no, viewport-fit=cover`, which desktop browsers ignore); with a mouse scroll bars
  stay and zoom works, only double-tap zoom is off. (Replaces `mobile-first.css` and
  `desktop-first.css`.)

The app defines the colors, light (on `:root`) and dark (on `:root[data-theme='dark']`, see
`followTheme`): `--bg`, `--surface`, `--text`, `--muted`, `--border`, `--control-border`,
`--accent`, `--accent-text`, `--accent-soft`, `--focus` (optional: else `--accent`), `--positive`,
`--negative`, `--warning`. Their meaning is the same in every app (only the hues differ): `--bg`
the page, `--surface` what lies on it (top bar, cards, dialogs, notices), in both themes the
lighter of the two (white on a tinted page in light); `--accent` the app's own color;
`--positive` on, done, right, income; `--negative` errors, wrong, destructive, expenses;
`--warning` something to look at that isn't an error.

### `keel/desktop`: files in the desktop app and the browser

The TypeScript half of the desktop app's files, text and binary (e.g. MIDI); the Rust half
(commands `read_file`, `write_file`, `read_file_bytes`, `write_file_bytes` (writes atomic),
`file_exists`, `data_location`, and Tauri's dialog plugin) is the Rust crate's `keel::desktop`
(below). The Tauri
modules (`@tauri-apps/api`, `@tauri-apps/plugin-dialog`, which the app has) are loaded on demand,
only in the desktop app.

```ts
import { DesktopFiles, dataLocation, fileNameOf, isDesktop, onWindowClose, readFile, readFileBytes, requestPersistentStorage, saveFile, writeFile, writeFileBytes } from 'keel/desktop';

// the app's files in the dialogs, e.g. in its lib/desktop.ts
export const files = new DesktopFiles({ fileTypeName: 'Discipline file', backupFileName: 'discipline-backup.json' });
const path = await files.chooseFileToSave('Back up to', settings.backupPath ?? (await files.suggestedBackupPath()));

// a binary file type: several extensions, no backup
const midiFiles = new DesktopFiles({ fileTypeName: 'MIDI file', extensions: ['mid', 'midi'] });
if (isDesktop) {
	const path = await midiFiles.chooseFileToSave('Export a MIDI file', 'song.mid');
	if (path) await writeFileBytes(path, bytes);
} else await saveFile(bytes, 'song.mid', 'audio/midi');
```

- `DesktopFiles({ fileTypeName, backupFileName?, extension?, extensions? })` (extension default
  `json`; `extensions`, e.g. `['mid', 'midi']`, instead of it for several): `chooseExistingFile(title)`
  and `chooseFileToSave(title, defaultPath)` (both dialogs filter by all the extensions; a name
  saved with none of them gets the first, and then it asks "<name> already exists. Replace it?"
  itself), and `suggestedBackupPath()` (in the Documents folder: a bare name would mean the folder
  the app was started from; throws if no `backupFileName` was given).
- `isDesktop`, `readFile(path)`, `writeFile(path, text)`, `readFileBytes(path)` (a `Uint8Array`),
  `writeFileBytes(path, bytes)`, `fileExists(path)`, `dataLocation()` (`{ path, portable }`),
  `onWindowClose(beforeClose)` (waits for it at most 5 s, then closes), `fileNameOf(path)`. Writes
  are atomic (the file has the old content or all of the new). Bytes pass as raw IPC bodies and
  responses (not JSON number arrays), the path of `writeFileBytes` percent-encoded in a header.
  Failures are `Error`s with Tauri's message.
- Browser: `saveFile(contents, fileName, type?)` hands a file to the user: the share sheet on touch
  screens ("Save to Files" on iOS), else a download; false if the share sheet was canceled.
  `contents` is text or, unchanged, a `Uint8Array` or `Blob` (`type` default `application/json`;
  if the share sheet refuses it, text goes as `text/plain`, bytes as `application/octet-stream`;
  Chrome on Android shares neither for e.g. `.mid`, so there it's a download).
  Call it right from the click (no await before it). `requestPersistentStorage()` asks the browser not to
  evict the data.

### `keel/workspace`: the app's data in the browser storage

The working copy in IndexedDB (in the desktop app: in files in its data folder, see below): every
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
backup has). All apps on one origin share one IndexedDB store (Keel's src/kv, the database idb-keyval used before): every key and prefix must be
the app's own (an empty one is refused); nothing outside them is ever deleted.

**The desktop app's data in files** (2026-12): in the desktop app the same keys and values are kept
in `<data dir>/workspace/` (the crate's `desktop::store`: `index.json` names a blob per key,
`blobs/<sha256>`; a commit writes the new blobs, then replaces `index.json` atomically), where Keel's
desktop app can sync them while the app is closed (no other program can read a webview's
IndexedDB). The commands (`workspace_open`, `workspace_read`, `workspace_commit`) come with
`keel::generate_handler!`. Upgrade path: the first start copies the app's keys from IndexedDB into
the files in one commit and leaves IndexedDB as it was, with the marker `<workspace key>:moved-to-files`
(never copied twice). A damaged store reads as unreadable data (Clear moves it to
`workspace-damaged-<time>` and starts a new one). A faked Tauri without these commands (the apps'
desktop e2e tests) keeps using IndexedDB; a test that wants the files fakes the three commands
(see Keel's tests/e2e/workspace-desktop.spec.ts).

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
  `planImportFile(fileName, text)` (the profile the file belongs to: `candidate.profile`, see below),
  `chooseImport()` (desktop), `applyImport(candidate, { name? })` (refused if the data changed since),
  `undoImport()`, `keepImport()` (no longer undoable, e.g. the banner dismissed), `exportFile()`
  (call right from the click).
- `backupPath` (the backup file, null: none), `chooseBackupFile()` (the dialog, suggesting the current file or one in the Documents folder), `setBackupPath(path | null)` (writes every profile's file at once), `backupNow()`, `backupAll()` (every profile's file, also unchanged: Settings' "Write now"), `flushBackup()`. A path Keel's desktop app set while the app was closed (`BackupPathSetting.changedWhileClosed`, `KeelSettings` has it): the start writes every profile's file. A rename, also by sync, rewrites the file (it names the profile).
- **A file belongs to its profile** (2026-12-16): exports and backup files carry a top-level
  `"profile": { "id", "name", "renamedAt" }` first, inserted by Keel (the app's own text stays as
  it is; an app's format must never use the key `profile`; older versions warn "Unknown key" and
  drop it). `planImportFile` takes it off before the app parses: a profile here with that data set
  → `profile: { pid, name, nameInFile? }` (merged into it, shown when applied; `nameInFile` when the
  file names it otherwise: the dialog asks which to keep, `applyImport(c, { name: 'file' })` takes
  the file's); none → `profile: { pid: null, name, dataset? }`, a new profile with the file's data
  set (the same profile on every device), or a new data set if that one was deleted. A file
  without the block: the start of the id in a backup file's name (older backups), else into the
  profile shown; with no profile, a new one ("Imported"). The app shows Import also while there's
  no profile (`NoProfile`'s `onimport`).
- `clear()`: no undo; forgets every peer's base (only while sync is off); the backup file keeps
  the last data. If the data was `unreadable`, the app reloads the page afterward.
- Sync (`SyncStore`): `current()`, `transact(peer, change)`, `onChange(listener)`, `forgetPeer(peer)`,
  `isEmpty(data)`, `ensureDataset(defaultName)`, `onDatasetChange(listener)`; `transact`'s change
  also gets the stored data set.
- The data set (2026-12, see keel/sync's data set check): `dataset` (`{ id, name, renamedAt }`, null
  until sync first needs one: it's then named after the device), `renameDataset(name)` (the newer
  name wins on every device; Settings → Data has the field). Stored as `dataset` in the workspace's
  value (the single key, or the records layout's head); missing in what older versions stored.
  `clear()` forgets it (the next sync joins the other device's data set).

Messages (thrown, in English): "The data stored in this browser can't be read (…)."
(`UnreadableDataError`), "Another tab changed the data at the same time. Please try again."
(`StaleWorkspaceError`, after 3 tries), "Your data changed in the meantime. Please try again.", "The
file wasn't written: it wouldn't read back correctly. Please report this."

### `keel/sync`: syncing between the user's devices

Phones (the web app) pair with a PC (the desktop app) by its QR code and connect over WebRTC; PCs
pair with each other (a code to compare) and connect over TLS. Both work on the home network and
over Tailscale (any 100.64.0.0/10 address): each PC tells the others, and phones, its home and
Tailscale addresses; each device keeps up to 8 addresses per paired PC (Settings → Sync → Details:
in the order they're tried, moved up and down, changed or added by IP, Keep, Remove; the least
recently used unpinned one is replaced) and tries them in that order: by default home network
addresses first, all at once, then Tailscale (a PC gives each group a 750 ms head start over the
next, and moves to a better address once it answers); once the user ordered them, new ones go last.
Devices also share what they know (`known`, since 2026-12-16): on connecting, each tells the other
its addresses of the PCs it's paired with, when each was last seen, the ones a user removed, and
the newest order and pins, so an address learned, removed or reordered on one device reaches all of
them in that app (the newest wins; IPs only, each device adds its own port of that PC). An
unkept address not seen for 30 days before that PC's freshest one is forgotten (since 2026-12-17; a
PC away for a while keeps them all; seen again, it comes back); addresses typed by hand are kept.
User-facing texts never name Tailscale ("your own networks"). A paired device is accepted from any address (its key or token
decides); pairing and asking to sync only from the home network or Tailscale. A device asking to
sync gets Accept, Ignore (it may ask again later) or Block (refused until unblocked). The desktop app's
Rust side is only the transport and the pairing; the sync itself (`PeerSession`: three-way merge
rounds against the base each pair of devices last agreed on) runs in the page on both sides, over
keel/workspace's working copy and bases. Networking is off at every start unless the user chose
otherwise ("Sync when <app> starts": On, Off, As last time); the header's switch turns it on. A new
`hello` on a connection that's syncing starts the conversation over on it (Keel's desktop app hands
an app's connections between itself and the open app this way; the answering side's `hello` says
`again` and starts nothing over itself).

The Rust side is the Rust crate's `keel::sync` (below): keel/sync calls its commands and listens to
its events by the names the apps' own Rust code had (`sync_start`, `sync_send`, …,
`sync-connected`, `sync-message`, …; see `desktop-sync.svelte.ts`).

The app wires it once, e.g. in `lib/sync.ts`:

```ts
import { createSync, type SyncFormat } from 'keel/sync';

export const syncFormat: SyncFormat<DisciplineData, ChangeSummary> = {
  version: FORMAT_VERSION, // sent in `hello`; both devices must have the same (a number, or a string)
  parse: parseDiscipline,
  serialize: serializeDiscipline, // sent and hashed: equal data must give equal text, on every version
  merge: (base, ours, theirs) => {
    const r = merge(base, ours, theirs);
    return { data: r.data, conflicts: r.conflicts.habits.length + r.conflicts.entries.length };
  },
  summarize: summarizeChanges, // the app's ChangeSummary, handed to `report`
  total: totalChanges, // 0: nothing to report
};

export const sync = createSync({
  workspace, // keel/workspace's Workspace (its `hash` must be keel/sync's `hashText`)
  format: syncFormat,
  // literal, as on users' devices and on the wire: never change or derive them
  names: {
    appName: 'Discipline', // in messages ("Is Discipline running there?")
    codePrefix: 'DS1', // the QR code's first field (the Rust side writes it)
    channelLabel: 'discipline', // the WebRTC data channel (as the Rust side has it)
    storageKey: 'discipline-sync-v1', // IndexedDB: this phone's id and its pairings
    lockName: 'discipline-sync', // Web Lock: one tab syncs
    lastSyncedKey: 'discipline-last-synced-v1', // localStorage
  },
  report: (r) => notices.info(`Synced with ${r.peer.name}. …`), // after a round that changed something here
});
```

The apps' names: CashGuard `CashGuard`, `CG1`, `cashguard`, `cashguard-sync-v1`, `cashguard-sync`,
`cashguard-last-synced-v1`; Cogito `Cogito`, `CO1`, `cogito`, …; Clavile `Clavile`, `CL1`,
`clavile`, … (`tests/sync/apps.test.ts` has them all).

Start it after the workspace: `const stop = await sync.start()`. On the desktop, a Rust side that
can't start doesn't make `start()` throw: `sync.problem` says why. On a phone or in a browser,
`start()` throws if this device's pairings can't be read (IndexedDB failing): catch it and show
"Syncing can't start: …", as the apps do. The screens:

```svelte
<SyncSwitch {sync} />                       <!-- the header's switch: on/off and how it goes -->
<Devices {sync} formatDate={(ms) => formatDay(Math.floor(ms / 1000))} />   <!-- in Settings: pairing, the devices, this device's name -->
```

`formatDate(ms)` for "synced on …" (default: the browser's date format). `sync` is a `DesktopSync`
or a `PhoneSync` (`Sync<D, S>`); both have `manager` (`connections`, `problems`, `lastSynced`),
`enabled`, `setEnabled(on)`, `rename(name)`, `forget(id)`. `PhoneSync`: `status`, `pairings`,
`device`, `canChange` (only the tab that syncs), `pair(code)`. `DesktopSync`: `info`, `phones`,
`pcs`, `found`, the PC pairing (`pcPairing`, `pairPc`, `confirmPcPairing`, `cancelPcPairing`,
`setPairingAllowed`), `startPairing()`/`stopPairing()` (the QR code), `forgetPc(id)`, `problem`,
`onPaired(listener)`. Clearing the
workspace forgets the bases: allow it only while `sync.enabled` is false, as the apps do.

**Keel gives a phone pairings** (2026-12): a phone connecting to its PC may be answered by Keel's
desktop app instead of the app (the app is closed there; same port, key and token check). Its first
message then is `{ "type": "keel", "v": 1, "from", "add": [pairing], "remove": [pcId] }` instead of
`hello`: the phone adds those PCs (address, key and a token they accept already) and removes those,
saves, and answers `{ "type": "keel-done", "v": 1, "pairings": [{ pcId, name, fingerprint }] }` (or
`error`). Since 2026-12-11 the message may also carry `name` (this device's new name) and `dataset`
(`{ id, name, renamedAt }`: the same data set's newer name, `adoptDataset`), and the answer has
`device` (`{ id, name }`) and `dataset`; Keel stays connected while its user changes things (a
message per change) and its closing counts as an ordinary end (no failure, a short pause). The
Devices screen says what Keel changed (`phone.fromKeel`). An older phone ignores the message: it
gets nothing and reconnects as when a sync failed.

**Asking with a code** (2026-12-11): a device that was handed another one (by Keel's desktop app)
can sync with it before that one knows it. It asks, and the asked PC's user accepts once both
screens show the same 6-digit code (from both ids, the PC's key and two numbers, each committed to
before the other is known, as the PCs' pairing code):
- PC → PC: the dialing PC sends `ask: true` with its `sync`; a PC that doesn't know it answers
  `ask` (its committed number), then `reveal`, and later `accepted` or `refused`
  (`sync-pc-ask` events, `sync_pc_answer`). A PC that refused this one is remembered
  (`PairedPc.refused_at`) and not asked again until "Ask again" (`sync_pc_ask_again`).
- Phone → PC: a pairing without a token asks (`{ t: 'ask', id, name }`, then `nonce`; the PC answers
  `ask`, `reveal`, then `ok` with a token or `denied` with `refusal`; `sync-phone-ask` events,
  `sync_phone_answer`). A refused pairing is marked `refused` on the phone ("Ask again" in Devices).
- A PC or phone the user removed is refused without asking (`SyncState.removed`; pairing again
  takes it off). Asks are rate-limited (one at a time, 30 s apart; an address that was refused, or
  gave up, isn't heard for 5 minutes). The popup is in SyncSwitch (every app mounts it), and warns
  when the name is one a paired device has.

**The data set's mirror** (2026-12-11): a desktop app writes its data set into `sync.json`
(`dataset`, command `sync_set_dataset`, at start, on a change and when sync is turned on) so Keel's
desktop app can show it while the app is closed. Keel renames it there (a newer `renamedAt`), and the
app takes that name at its next start (`SyncStore.adoptDataset`; the workspace saves it and passes it
on as a rename made there).

**The data set check** (2026-12): two devices' data that isn't related, e.g. two people's habits
after pairing the wrong phone, is never merged without asking. Each side's data set
(keel/workspace's `dataset`) goes with `hello` and each round; the merger merges only if both have
the same data set, or they synced before (a base), or either side has no data (`isEmpty`: it joins
the other's data set). Otherwise nothing changes on either side, and Settings → Devices says so
under that device: "Her iPhone has another Demo data set (“Hers”; this one is “Personal”). Syncing
would combine them." with **Combine data sets** (asked twice: it can't be undone;
`manager.combine(id)`, kept for that device until the app restarts; also `manager.unrelated`) next to
Remove. After combining (or any merge), both have one data set: the one with data if the other had
none, else the smaller id, so devices linked through others end up with one (`agreeOn`); the newer
name wins. A rename (here or brought by a sync) is passed on to the other connected devices. A device on an older version (no data set
in its messages) syncs without the check, as before; so does a test's `SyncStore` without
`ensureDataset`. Two devices that synced before the check existed agree on the merger's data set
without asking.

Also exported, for tests and the desktop's own tools: `PeerSession`, `SyncManager`, `isMerger`,
`hashText`, `SYNC_PROTOCOL`, `splitFrames`/`Reassembler`/`FRAME_PAYLOAD`, `parsePairingCode(text,
prefix)`, `answerFor`, `connectToPc`, `pairMessage`/`authMessage`, `QrScanner` and the types.
`jsqr` comes with Keel (loaded only while scanning).

`keel/sync/types` has only the types (`SyncFormat`, `SyncReport`, `SyncMessage`, `DeviceInfo`), free
of the DOM: for the app's `core`, which is type-checked without the DOM (e.g. `export const
syncFormat = { … } satisfies SyncFormat<Data, ChangeSummary>`). Its other entries pull in browser
modules.

`keel/sync/core` is the same without the screens and Svelte state (the protocol, frames, pairing
codes, the handshake), for e2e tests that play the other device in Node. Node doesn't load
TypeScript from `node_modules`, so load it through Vite there:

```ts
import { runnerImport } from 'vite';
const { PeerSession } = (await runnerImport<typeof import('keel/sync/core')>('keel/sync/core')).module;
```

Everything on the wire and on disk is pinned by tests (`tests/sync/`): the messages and their
order, recorded from the apps' own code and replayed against Keel's both ways (a phone on the new
web app syncs with a PC on an old desktop build, and back), `hashText`, frames, the QR layout, the
SDP answer, the first messages, and each app's names and stored shapes. `SYNC_PROTOCOL` stays 1: a
change must be additive (both sides ignore unknown fields) or come with a plan for older devices.

The components use the app's CSS variables like keel/ui's, plus `--positive` (connected, on; else
`--accent`). Texts are in English and name the app.

Moving an app to it: delete `src/core/peer-sync.ts` and `src/lib/sync/` (framing, pairing code, phone link, phone/desktop sync, manager,
Devices, QrScanner, SyncSwitch); `jsqr` can leave the app's dependencies. Keep the app's own tests
of what stays its own (format, merge, change summary), an e2e test that seeds `<app>-sync-v1` and
the last-synced key and loads them, its desktop-sync e2e against its fake Tauri backend, and its
phone-sync e2e against its Rust endpoint (`sync_endpoint` example), which checks the app's real
Rust side against keel/sync.

- Don't re-export keel/sync's values (`PeerSession`, `hashText`) from the app's `src/core`: the
  app's Node-side e2e specs import `src/core`, and Node can't load Keel's TypeScript from
  `node_modules`, so every spec importing `src/core` would fail. Import them from `keel/sync` in
  `src/lib`, and get them in Node-side specs through `runnerImport` (above). Types may be
  re-exported (`export type`).
- The app's e2e hook that builds a `SyncManager` (e.g. `__disciplineTest` in sync.spec) changes to
  `new SyncManager({ workspace, format, names, report }, self)`.
- The dev server finds Keel's own dependencies late (Keel isn't pre-bundled), and may reload the
  page while you work (the e2e tests use a build, so not there): the `appVersion` plugin pre-bundles `jsqr`; add
  the Tauri modules the app uses to its own `optimizeDeps.include` if that happens.

### `keel/module`: the app's merge logic for Keel's desktop app

Keel's desktop app syncs an app's data in the app's place while the app is closed, with the same
keel/workspace and keel/sync code, on the app's files (see "The desktop app's data in files"). For
that, the app hands it its data format, merge, keys and names as one self-contained ES module:

1. `src/keel-module.ts`, plain TypeScript (the app's core, `hashText` from `keel/sync/core`; no
   Svelte, no DOM, no Tauri: the build refuses `.svelte`/`.svelte.ts` files and `@tauri-apps/*`):
   ```ts
   import { defineKeelModule } from 'keel/module';
   export default defineKeelModule({
     keelModule: 1,
     workspace: { format, storage, basePrefix, channel, hash: hashText, defaultFileName },
     files: { fileTypeName, backupFileName },
     sync: { format: syncFormat, names: SYNC_NAMES },
     describe: (changes) => '…', // optional: what a round brought in, in words
   });
   ```
   Give the types explicitly (`defineKeelModule<Data, ImportPlan, ChangeSummary>(…)`): inferred,
   the data type falls back to `object` and the app's `Workspace` spread no longer type-checks.
   The app's `Workspace` and `createSync` take the same values from it (spread `module.workspace`,
   use `module.sync.format`/`names`), so the two can't drift.
2. `keelModule('src/keel-module.ts')` from `keel/module/vite` in vite.config.ts's plugins: the
   build gets `keel-module.js` (bundled on its own, no imports left; not precached for phones).
3. Nothing at run time: the crate's desktop setup writes it into the data folder at every start
   (only when it changed; not under `tauri dev`).

Keel can sync an app only once it has started with a version that has the module.

### `keel/log`: the diagnostics log

Short lines with a timestamp about what happened, for the user to copy into a message when
something didn't work ("sync took long to find the PC"). Events only, never the user's data: no
habits, transactions or notes, no pairing secrets or tokens. Lines may name devices and their local
addresses. Nothing is ever sent anywhere: the user copies the log by hand.

What Keel logs by itself (areas `sync` and `updates`):

- keel/sync on a phone: sync turned on/off, each connection attempt (the PC's name and ip:port), its
  outcome with the time it took and the error, the pause before the next try, pairing, the app going
  to the background and back (and a possibly stale connection closed), the network coming back,
  why a connection closed and whether it had synced. A failure that repeats (a PC that's off is
  tried every 10 s) is logged once, until it connects and syncs or fails another way, so it doesn't
  push the rest out of the log;
- keel/sync on both sides: a connection's first sync round and each that brought changes (how many,
  not what), or why a round failed (once per problem); in the desktop app the sync starting, its address, phones and PCs connecting and closing,
  the PCs found on the network, a PC that refused;
- keel/updates: each check (up to date, a new version, or why it failed), downloading, updating,
  installing (when the app exits).

The app's own lines go in the same way: `log.info(area, message)`, `log.warn(…)`, `log.error(…)`.
Logging never throws and never waits.

```ts
// main.ts, first thing
import { log } from 'keel/log';
import { APP_VERSION } from 'keel/updates';

void log.start({ storageKey: 'discipline-log-v1', appName: 'Discipline', version: APP_VERSION });
```

`start` loads the kept lines (IndexedDB, Keel's shared store: prefix the key with the app's
name) and keeps the newest 500, saved 2 s after a new line and when the app goes to the background
(a reload right after a line may lose it; `flush()` saves now, `flushWithin(ms)` waits at most that
long, e.g. before a reload: keel/updates does so, so a storage that doesn't answer never holds up
an update). Lines logged before `start` are kept too. The stored shape
(`{ entries: [{ time, level, area, message }] }`) is on users' devices: `tests/log/storage.test.ts`
pins it with each app's key (`discipline-log-v1`, `cashguard-log-v1`, `cogito-log-v1`,
`clavile-log-v1`); a change needs a migration.

`log.text()` is the plain-text dump: a header (app, version, home screen app / browser / desktop
app, user agent, time zone), then one line per entry in local time:

```text
2026-12-01 14:03:12.345 info  sync  Connecting to Desk (192.168.1.20:47680)
2026-12-01 14:03:27.351 warn  sync  Can’t connect to Desk (192.168.1.20:47680) after 15006 ms: The PC can’t be reached. Is Discipline running there, on the same network?
2026-12-01 14:03:27.352 info  sync  No PC reached: next try in 2 s
```

The app's part: a "Copy log" button in Settings that calls `log.copy()` right in the click handler
and shows its own notice. Safari (the iPhone's home screen app too) allows the clipboard only during
the tap, which an `await` before writing would end: `copy()` hands the text to the clipboard as a
promise (`ClipboardItem`), falls back to `writeText` and then to the old copy command, and returns
whether it worked.

```svelte
<button type="button" onclick={async () => (await log.copy()) ? notices.info('Log copied. Paste it into a message.') : notices.error('Can’t copy the log here.')}>Copy log</button>
```

In the desktop app, `text()` also asks the Rust side for its lines (the crate's command `keel_log`,
feature `desktop`: nothing to register) and merges them by time, marked `[pc]`:
`… info  [pc] sync  phone connection 3 from 192.168.1.30:51234: My iPhone (0123456789abcdef) connected`. The Rust side keeps
its newest 500 lines in memory only (lost when the app exits; the window's own lines are kept):
Keel's own from Info up (phone connections accepted, refused and why, sessions ending and why, PCs
found and dialed, the endpoints' addresses, updater checks, downloads and installs; what repeats
every few seconds, such as a phone refused again, dialing a PC that’s off or an address that can’t be served, only when it
changes), anything else
(Tauri, str0m, …) from Warn up. An app that logs from Rust with the `log` crate gets its Warn and
Error lines in there too.

### Rust crate `keel`: the desktop shell and sync's Rust side

`crates/keel`: the Tauri desktop app's shell (feature `desktop`: one instance at a time, the file
commands `read_file`, `write_file`, `read_file_bytes`, `write_file_bytes`, `file_exists`,
`data_location`, the portable folder, the main window, the log: tauri-plugin-log with Keel's in-memory
lines for keel/log, command `keel_log`, and stdout in a debug build), the Rust side of keel/sync (feature `sync`, which
includes `desktop`: phones over WebRTC with str0m as an ICE-lite endpoint, other PCs over TLS 1.3 with
pinned certificates and mDNS, pairing both, `sync.json`), and the desktop app's updates (feature
`updater`, which includes `desktop`; see "Desktop updates"). The commands are plain app commands with
the names keel/desktop and keel/sync invoke (no plugin: no `plugin:…` names, no capability entries).

```toml
# src-tauri/Cargo.toml
[dependencies]
tauri = { version = "2.12.7", features = [] }
# (also for its permissions in capabilities/: tauri-build finds them only in direct dependencies)
tauri-plugin-dialog = "2"
keel = { git = "https://github.com/Matze64x/Keel", rev = "<commit>", features = ["sync"] }
```

The app's names come in once, literally (they're on users' devices and on the wire: never change or
derive them; Keel's `crates/keel/tests/golden.rs` holds each app's):

```rust
// src-tauri/src/lib.rs
/// Discipline's names for Keel: literal, as on users' devices and on the wire (never change them)
pub const KEEL: keel::Config = keel::Config {
    desktop: keel::desktop::Config { portable_dir: "Discipline-data" },
    sync: keel::sync::Config {
        default_port: 47680,                       // UDP and TCP port of a new identity
        code_prefix: "DS1",                        // the QR code's first field (keel/sync's codePrefix)
        channel_label: "discipline",               // the data channel (keel/sync's channelLabel)
        service_type: "_discipline._tcp.local.",   // mDNS: PCs find each other by it
        mdns_host_prefix: "discipline-",           // mDNS host: + device id + ".local."
        tls_name: "discipline",                    // TLS server name a PC dials with
        pair_hash_prefix: "discipline-pair-v2",    // the PC pairing code's hash: both PCs must agree
        thread_name: "discipline-sync",
    },
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    keel::desktop::builder(&KEEL).run(tauri::generate_context!()).expect("error while running the Discipline desktop app");
}
```

`main.rs` stays (`discipline_lib::run()`), as do `tauri.conf.json` (its identifier decides the data
folder and the single instance; the window is `"create": false`, the builder creates the first one,
in the portable folder's `webview` if there is one) and `capabilities/`.

`keel::desktop::builder(&KEEL)` registers, in this order, the single-instance plugin (it must be
first; a second start focuses the running window), the dialog plugin, sync's state, Keel's commands,
and the setup (the log plugin in debug builds, the data folder, the window, and with feature
`updater` Tauri's updater plugin and Keel's, which installs an update when the app exits). The app adds its own
plugins or state to it. Its own commands: `.invoke_handler(keel::generate_handler![my_command])`
(Keel's and the app's; `tauri::generate_handler!` alone would drop Keel's). Its own setup:
`.setup(|app| { keel::desktop::setup(app, &KEEL)?; …; Ok(()) })` (a second `.setup` replaces Keel's).
Start from `builder()`: a `tauri::Builder` of the app's own with `keel::generate_handler!` lacks
sync's state (its commands fail at run time). Don't register the dialog plugin again: `builder()`
does (the app keeps it as a dependency only for its capabilities).

The e2e test endpoint for phones (the app's phone-sync spec runs `src-tauri/target/debug/examples/sync_endpoint`),
`src-tauri/examples/sync_endpoint.rs`:

```rust
fn main() {
    keel::sync::test_endpoint::run(discipline_lib::KEEL.sync);
}
```

Same contract as before: `sync_endpoint <state folder>`, the pairing code on the first stdout line
(secret `E2eTestSecret0123456`), then JSON lines per event; JSON commands on stdin.

The apps' values (`default_port`; the rest is the app's name in lower case in the pattern above):
Discipline 47680 `DS1`, CashGuard 47652 `CG1`, Cogito 47720 `CO1`, Clavile 47750 `CL1`;
`portable_dir` `<App>-data` (`Discipline-data`, `CashGuard-data`, `Cogito-data`, `Clavile-data`);
empty: never portable (Keel's desktop app, which ships installed only).
`keel::known` has them all, pinned against the apps' own builds; the app writes its `KEEL`
literally and keeps a test that it's unchanged, since a typo loses a portable copy's data, or
the discovery by and pairing with PCs on older builds:

```rust
#[test]
fn keel_config_is_unchanged() {
    assert_eq!(KEEL, keel::known::DISCIPLINE);
}
```

Moving an app to it: delete `src-tauri/src/files.rs`, `data_dir.rs` and `sync/`; replace `lib.rs`
and `examples/sync_endpoint.rs` as above; in `Cargo.toml` keep `tauri`, `tauri-build` and
`tauri-plugin-dialog`, add `keel`, drop the rest (`log`, `tauri-plugin-log`,
`tauri-plugin-single-instance`, `str0m`, `serde`, `serde_json`, `qrcode`, `gethostname`, `sha2`,
`getrandom`, `rustls`, `tokio-rustls`, `tokio`, `mdns-sd`, and `tempfile`); keep the release
profile. The Rust tests move to Keel; the app keeps `cargo test`/`cargo clippy` (they build it) and
its phone-sync e2e (its web app against its real endpoint: the QR prefix and the handshake). Bump the Cargo pin with the npm
one, in one commit: the TypeScript side invokes what the Rust side registers.

Wire and disk are pinned by `crates/keel/tests/golden.rs` against the apps' own builds from before
Keel (each app's `sync.json` loads and is written back byte for byte, its key gives the fingerprint
its QR code had, the QR layout, the PC pairing code, the mDNS announcement); a file from before PCs
synced gets the app's default TCP port. CashGuard's stricter reading of `sync.json` isn't kept:
Keel reads every app's files (all of them write every field).

**The app's lock** (2026-12): while it runs, the app holds an operating-system lock on `keel.lock`
in its data folder (`desktop::lock`, taken in `setup`; released when the process ends, also when
it's killed). Keel's desktop app (below) changes an app's `sync.json` only while it can take that
lock, i.e. the app is closed; an app starting meanwhile waits for it (up to 3 s, then it starts and
takes the lock as soon as it's free) and says so in `keel.want` (touched every second while it
waits, removed once it holds the lock): Keel answering phones in its place lets go at once
(`lock::wanted`), so the app gets its usual port. Holding the lock, the app writes `keel.want` into
`keel.lock` (`STEPS_ASIDE`): Keel answers phones only for an app whose last run did (an older one
wouldn't ask for its port back). `sync.json` keeps fields a version doesn't know
(`SyncState::other`), so an older reader never drops a newer one's.

### Keel's desktop app (`app/`)

Keel's own desktop app (Tauri, identifier `matze64x.keel`, program `keel`): every device with the
user's apps on one board (app/src/Grid.svelte). A column per app, a row per physical device (this
PC first), a cell per app copy (an app's identity on a device: its status in a word and one line,
model.ts `cellStatus`); a cell opens the copy's settings in a side panel (app/src/Panel.svelte,
CopySettings.svelte), a device its own (name, backup of all apps, removal); below, the copies not on
a device yet. The apps
installed on this PC are found by their data folder (`<system data folder>/<identifier>`; portable
copies aren't found); the apps' identifiers are in `keel::known::APPS`, Keel's own names in
`keel::known::KEEL`.

- **Devices** (app/src/store.svelte.ts, `devices.json` in Keel's data folder): a PC is its Keel
  (its apps are put on it automatically); a phone is made by the user (an unassigned copy's panel: "Put on a device…" → "New
  device…"), since each app on a phone has its own id. The list, which copy is on which device and
  what Keel last saw of each copy are shared with the connected Keels and merged entry by entry
  (the newer wins; removals are marks, never deletions).
- **Connect** (off at every start, on the user's own network only): connects to Keel on the other
  PCs (paired with a code under "Other PCs") and answers phones for every app that's closed on this
  PC (`keel::manager::serve_phones`: on the app's port, with its key, holding its lock; when the app
  starts, it asks for its lock (`keel.want`) and Keel lets go at once, port first). A paired phone
  that opens the app with sync on reaches Keel instead and stays connected while it's open
  (app/src/phones.svelte.ts).
- **Syncing a closed app's data in its place** (app/src/stand-ins.svelte.ts): while Keel serves a
  closed app, it also serves the app's other PCs (TCP port, mDNS, dialing its paired PCs, with its
  key; asks are answered "busy": the app answers them itself), loads the app's Keel module
  (`keel-module.js`, see keel/module) and syncs phones and PCs with the app's own data files, with
  keel/workspace and keel/sync as the app does. Only data files the app made are used; an app on a
  version without them (or without a module) shows "Update X on this PC and open it once", and its
  other PCs are disconnected rather than kept waiting.
- **Keel syncs for the apps** ("Let Keel sync": `keelSyncs` in the app's keel-settings.json, set in
  the app's Devices screen or a copy's settings here; app/src/nets.svelte.ts): while Connect is on,
  Keel holds the app's ports and identity for good (the crate's `SyncNet`, one per app), so phones
  and PCs can't tell Keel from the app. While the app is open, its window runs the sync rounds
  through Keel (keel/sync's `KeelTransport`: its `sync_*` commands are answered by Keel's SyncNet
  for it, the networking's events come from Keel; `{ t: 'attach' }` hands it the connections);
  while it's closed, Keel's stand-in does, on the same connections (none is dropped: the
  conversation starts over). The app never serves its own ports then; with Keel's Connect off it
  shows why and waits (`paused`/`resume`); without Keel at all it can turn the setting off itself.
  Its sync switch is Keel's then: disabled, "Sync on through Keel" or "Waiting for Keel"
  (`DesktopSync.viaKeel`/`keelActive`; `setEnabled` refuses), and the startup choice is hidden.
- **In the background** (Settings; `keel-app.json` in Keel's data folder): "Keep running when the
  window is closed" (a tray icon with Open and Quit; on Linux only where libayatana-appindicator3
  is installed, else the setting says so), "Connect when Keel starts", and "Start with the PC"
  (the system's autostart, `--background`). Keel started with `--background` never shows its
  window and turns Connect on; starting it again without it shows the window. Keel also writes its
  program's path into each app's keel-settings.json (`keelProgram`): an app Keel syncs for that
  finds no Keel starts it so, once per run and never after it has linked (the user may have quit
  it). Quit from the tray lets the window save first (the stand-ins' backups, the device list).
- **Apps running on this PC** (app/src/links.svelte.ts, the crate's `sync::local`): Keel listens on
  127.0.0.1 and writes `keel-link.json` (port and token) into its data folder and that file's path
  into each app's keel-settings.json (`keelLink`); each running app links to it by itself (both
  prove the token with HMAC, it's never sent). Keel sends `{ t: 'connect', on }` (Keel's Connect switch: Keel turns on the app's
  sync once the app told its state, and off again only where it turned it on) and
  `{ t: 'settings', updates?, backupPath? }` (the grid changes a running app's Updates choice and
  backup file through the link; a backup path must be whole; a new one is written at once) and
  `{ t: 'backup', n }` ("Write now": every profile's file). The app answers
  `{ t: 'status', v: 1, enabled, updates, backupPath, backupNow }` (keel/sync's DesktopSync;
  `backupNow`: it takes `backup`, its answer adds `backupDone: n` and `backupError` if it failed).
- **The PCs' addresses are Keel's data** (since 2026-12-17, `app/src/known.ts`): every few minutes
  and after a change, Keel gathers what this PC's apps know of the PCs they're paired with (the
  crate's `tell_known`, command `keel_known_read`) and this PC's own addresses (`keel_reach`) by
  physical device into its device list (`addresses`, shared with the other Keels: per IP the later
  seen and removal, the newer order and pins), and merges that back into every app here
  (`keel_known_merge`, as a device it connects to would tell it). Only apps Keel can change now
  (closed, or synced by Keel). A PC's row lists its addresses (Addresses: order, Keep, Remove, add
  by hand), each change going to every app on the user's devices; a copy seen again records it at
  most every 10 minutes (`SEEN_EVERY_MS`), so every Keel shows when any Keel last saw it.
- **A copy is changed at once where it can be**: this PC's while its app is closed; another PC's
  while its Keel is connected and the app is closed there (that Keel changes it); a phone's while
  it's connected to this Keel (keel/sync's `keel` message). Otherwise the change waits in Keel's
  device list (`pendingChanges`, since 2026-12-17) and the Keel that next can makes it, in the order
  made: the one the phone next connects to; the PC's own once the app is closed there (Updates and
  backup at once through a running app's link). Pairing works that way with either side away: the
  PC's acceptance of the phone's token and the phone's new PC each wait for their side (shown as it
  will be, a PC of this PC's own as it is; "Waiting for <phone>": Cancel, which also takes a PC's acceptance of
  a waiting pairing back; a failed try says why and is tried again on its next connection; a newer
  change to the same field or PC, waiting or made at once, replaces a waiting one; a done one stays
  done whatever another Keel tried later; a Keel from before never makes them: a phone there says
  "Update Keel on …", a PC whose Keel is from before (`seen.waits` missing) is only handed over).
  Everything else is shown as Keel saw it last, read-only. The settings: the device's name (one per device: copies that can't be changed
  then get it the next time they can), the data set's name, the PCs and phones it's paired with
  (Remove takes the pairing from both sides when both can be changed), "Pair with a PC…" (the
  side that's dialed accepts first; a phone gets the PC with a new token that PC accepts; a PC that
  can't be changed now is only handed over, as Keel last saw it, and asks with a code the first time), the
  Updates choice and a PC copy's backup file (its keel-settings.json, `KeelSettings`: the app takes
  it at its next start, or Keel writes it at once while it syncs for the closed app; "Write now"
  writes this PC's files through the running app or Keel; "All apps to one folder" in this PC's panel gives each app
  `<folder>/<app>-backup.json`).
  app/src/actions.ts.
- Keel ↔ Keel messages: app/src/net.svelte.ts.

It's an app on Keel like the others, in its own folder: `app/package.json` installs this repository
as `keel` (`file:..`, as a copy: `install-links` in app/.npmrc, so it imports what an app gets; run
`npm install` there again after changing Keel), `app/src-tauri` uses the crate by path (feature
`manager`, `updater`), and `app/scripts/desktop.sh` builds, tests, installs and packs it as the
apps' do. CI (test.yml) checks it and, after all tests, releases it on every push to master
(`app-release.yml` with `directory: app`; this repository's secrets hold the apps' shared signing
key). Installed copies update themselves from this repository's releases.

### `keel/settings`: the Settings dialog

```svelte
<SettingsDialog
	bind:theme={settings.theme}
	{workspace} {sync} {updates}
	formatDate={(ms) => formatDay(ms)}
	busy={!workspace.ready} loadFailed={workspace.unreadable}
	clears="all habits and entries"
	{onimport} {onexport} {onclear} {onclose}
>
	{#snippet appearance()}<label for="date-style">Date format</label> …{/snippet}
	<DaysSection dayStart={…} weekStart={…} dayStarts={DAY_STARTS} disabled={busy} note="…" onchange={(changes) => workspace.edit(…, { undoable: false })} />
	<SettingsSection title="Piano">…</SettingsSection>
</SettingsDialog>
```

- `<SettingsDialog>`: the whole dialog, the same in every app and always in this order:
  **Appearance** (`ThemeSetting`, whose note already says "On this device only.", so the app's
  `appearance` snippet below it needs none), the app's own sections
  (`children`), **Sync** (keel/sync's `Devices`), **Data**, **App**, then "Done". A menu: the main
  page has a button per section (each SettingsSection draws its own, `menu.ts`), each opens as a
  pane with "‹ Settings" back (`section`: the one open at first). Titles are the sections' keys:
  an app's own must be unique and not Appearance, Sync, Data or App. Devices' pairing is allowed
  only while the Sync pane is open. A SettingsSection styles its direct children alike in every app: `label`, `.muted`
  (`.muted.note` for "On this device only." and the like), `.error`, `p` without margins. A dialog
  opened from Settings (e.g. Cartula's Editor colors) goes next to `<SettingsDialog>`, not inside it.
  - `clears`: what Clear data deletes ("Deletes all habits and entries on this device. Other
    devices keep theirs…").
  - `shortcuts` (default true): the app has Mod+O / Mod+S, shown on Import and Export.
  - `onimport`, `onexport`: the app closes the dialog and starts the file action right in the
    click; `onclear`: called once the user confirmed "Clear data?" here; the app closes the dialog
    and clears.
- `<SettingsSection title>`: one of the app's sections (h3 + content).
- `<DaysSection>`: Days for an app that counts days (new day starts at, week starts on; "For all
  synced devices."). The change is the app's (`onchange(change: DaysChange)`, an edit of its data
  with `{ undoable: false }`: choosing the previous value undoes it, user 2026-12-07); a failure
  shows in the section and the control goes back to the setting.
- `<DataSection>`: Settings → Data on its own (SettingsDialog includes it): the data set's name
  (field "Data set", button Rename: shown to other devices when their data set isn't related),
  Import, Export, "Clear
  data…" (asked first; disabled while syncing, `syncing`), and on desktop the backup
  file (Choose… / Change… / Turn off, with `workspace.chooseBackupFile()`) and the data folder.
  Takes anything shaped like `DataWorkspace` (keel/workspace's `Workspace` is).
- `<AppSection updates>`: Settings → App: the version, the update controls (Check for updates /
  Update / Download with their status, the Updates choice Automatic / Manual with "On this device
  only.", none in a portable copy), Copy log (with its notice) and `OpenSourceLicenses`; in a desktop
  copy its installer put there also "Uninstall…" (see `keel::uninstall` below).
  `updates.automatic` reads the app's setting.

#### `KeelSettings`: the settings Keel's desktop app changes

The Updates choice and (desktop) the backup file are Keel's settings rather than the app's: Keel's
desktop app shows and changes them for every app and device. On desktop they live in
`keel-settings.json` in the app's data folder (`{ "updates": "auto" | "ask", "backupPath": … }`,
unknown fields kept; the crate's `desktop::settings`, commands `keel_settings_read`/`_write`), which
Keel changes while the app is closed; a phone's Updates choice is changed over sync (keel/sync's
`keel` message, the `settings` sync option).

```ts
export const keelSettings = new KeelSettings({
	own: { get: () => ({ updates: settings.updates, backupPath: settings.backupPath }), set: (v) => ((settings.updates = v.updates), (settings.backupPath = v.backupPath)) },
});
await keelSettings.load(); // before workspace.start() and updates.start(): both read it then
// Updates: isAutomatic: () => keelSettings.updates === 'auto', setAutomatic: (auto) => void keelSettings.setUpdates(auto ? 'auto' : 'ask')
// Workspace: backupPath: keelSettings.backupPathSetting
// createSync({ …, settings: keelSettings.forSync(updates) }) — Keel's change goes through Updates (the service worker's policy)
```

The app's own settings stay where they were and are kept in step (`own`): a start reads them
synchronously, and they're the upgrade path. The first desktop start with this version writes the
file from them; a later start takes the file's values (Keel may have changed them) into them.

### `keel-licenses`: the third-party notices

Distributing an app (the web app, the desktop installers, selling it) requires shipping the
licenses and copyright notices of what it's built with. `npx keel-licenses` (in the app's repo)
writes them to `public/third-party-notices.txt`; commit it. The web app serves it (precached, so
offline too), the desktop app has it in its bundle, and `<OpenSourceLicenses />` (keel/ui, a
button for Settings → App) shows it.

- What's in it:
  - JavaScript: the npm packages reachable from `dependencies`, plus build tools whose code ends up
    in the bundle (Svelte's runtime, Vite's and vite-plugin-pwa's helpers, workbox-window), except
    the app and Keel; and what Keel's own code is based on (idb-keyval, for src/kv).
  - Rust: every crate compiled into the desktop app for the release targets (Linux, Windows),
    normal dependencies only (a few build-time crates remain: Cargo merges features), and the Rust
    standard library.
  - Each package's license and notice files (also `LICENSES/` and `third_party/` folders). A choice
    like "MIT OR Apache-2.0" is used under MIT, and the declined licenses' own files are left out;
    notices like `LICENSE-THIRD-PARTY` stay. A package without a license file gets the standard
    text with its authors (MIT, ISC, BSD-3-Clause) or is named with others of its license. Each
    distinct text once; where the MPL-2.0 parts' source is. Deterministic: code-point order, no dates.
- Anything that isn't a package (an icon traced from a public-domain drawing, a sound, data):
  `licenses.json` in the repo, `[{ "name", "what", "license", "source", "text"? }]`.
- The CI (app-test-and-publish.yml, desktop job) runs `npm exec --no -- keel-licenses --check`: it
  fails while the file doesn't match the dependencies, e.g. after a bump. Run `npx keel-licenses`
  and commit. Generate the file before moving the workflow pin to a Keel commit that has this check.

### `keel/test/playwright`: the end-to-end test setup

The whole Playwright config, in `playwright.config.ts`:

```ts
import { defineConfig } from '@playwright/test';
import { e2eConfig } from 'keel/test/playwright';

export default defineConfig(e2eConfig({ name: 'App', envPrefix: 'APP', port: 5410 }));
```

- Tests in `tests/e2e`, in Firefox and in WebKit as on the iPhone (projects `firefox`, `iphone`).
- Servers: the app most tests use, a production build at the root (in `dist-e2e`, built with
  `VITE_E2E=1`, served statically), the build as published below `/<name>/` (in `dist-pages`, which
  the publish workflow uploads), and two published versions for the update tests (`dist-update`).
  Not the dev server: a page load there is every module on its own (~250 requests to one Node
  process), which a busy machine slowed past the tests' timeouts. So the app's test hooks turn on
  with `if (import.meta.env.DEV || import.meta.env.VITE_E2E)`, keel/updates registers no service
  worker in that build, and `.gitignore` lists `dist-e2e`. (An app that sets its own `envPrefix` in
  vite.config.ts must keep `VITE_` in it; Svelte's dev-only checks don't run in e2e any more.)
- Ports from the app's own range, so the apps' tests can run at the same time: `port` the app
  under test, +1 the published build, +8 / +9 the update servers. Ranges: Discipline 5410,
  CashGuard 5420, Cogito 5430, Clavile 5440, Keel 5450, Cartula 5460.
- 4 workers on a developer's machine (the apps' runs may overlap), Playwright's default in CI;
  `E2E_WORKERS=<n>` overrides it.
- A test finds the servers with `e2eUrls(testInfo)`: `published` (the published build's URL),
  `updateServer` (this project's update server), `base`. `e2ePorts(port)` gives the ports.
- `makeProfile(page, name?)` makes the first profile (a new install has none).
  `chooseFile(page, open, files, { input? })` picks a file through the app's chooser (`open` makes
  the app open it). Use it for every import: automated Firefox sometimes ignores a second file
  chooser in one page, and the helper then sets the files on the input the app clicked.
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

## The apps' shared look and flows

All apps should feel like one family (user, 2026-12-03): the same structure, flows and meaning of
colors and controls. What differs on purpose: each app's accent and tints, and each app's own
screens. Every app is made fully for both phone and PC and adapts to the device (`adaptive.css`,
`touchFirst`). Keel's components carry the shared parts;
the rest is this list, which each app follows.

- **Top bar**: `AppHeader`: name, tabs, then the sync switch and the screen's tools, "?" (where the
  app has shortcuts, not on touch), the Settings gear last. On `--surface`, sticky.
- **Screens below a tab**: `PageBar`, ‹ back at the far left; Escape goes back on desktop.
- **Creating**: one primary button for the main thing ("New", or "New <thing>" where a screen has
  several), shortcut `n` on desktop. Where creating fast is the app's point (Cartula's notes), a
  round floating + at the bottom right instead.
- **Rows**: a tap opens the item. Actions on an item are inside its editor or its ⋯ menu (a compact
  Modal); no swipe actions.
- **Editing**: a Modal (full screen on phones, `compact` for short ones), × in the title bar; at the
  bottom the item's actions on the left (Delete as `.danger`), "Cancel" then the primary "Save" on the
  right. Dialogs whose choices apply at once have only "Done". Screens that edit text autosave.
- **Deleting**: at once, with a notice "Deleted “X”." offering Undo (Mod+Z). A confirmation only for
  what can't be undone, i.e. "Clear data?" (Cancel, then "Clear data" as `.primary.danger`).
- **Settings** (the gear, Mod+,): keel/settings' `SettingsDialog`, a full-screen Modal "Settings": a menu of its sections (each a pane with an h3 heading),
  in this order: **Appearance** (`ThemeSetting`, then other display settings of this device, e.g.
  the date format), the app's own sections (e.g. Days, Piano, Keyboard), **Sync**
  (keel/sync's Devices), **Data** (Import, Export, "Clear data…", in a `.button-row`; the backup on
  desktop; undoing an import is the `UndoImportNotice` banner, not a button here), **App** (`AppSection`), then "Done". Notes say "On this
  device only." or "For all synced devices." The sync switch is in the top bar, not here.
- **Empty screens**: `EmptyState`: what's missing plus the button that adds the first one.
- **Theme**: Automatic (default) / Light / Dark per device; colors by role as above.
- **Notices**: keel's `Notices` at the bottom; errors in a dialog as red text (`role="alert"`) in it.
- **Phone keyboard**: a number keyboard (`inputmode="decimal"`) may offer only the locale's
  decimal separator, e.g. a `,` and no `.`: a field with it reads `,` and `.` alike (amounts,
  IP addresses), and a date field takes `,` as a separator too. A field that needs other keys
  (letters, `-`) gets a keyboard with them.
- **Desktop keyboard**: "?" lists them; at least Mod+, (Settings), Mod+Z / Mod+Shift+Z / Mod+Y,
  Mod+O (Import), Mod+S (Export), `n` (new), `g <letter>` (tabs), Escape (back). (Cogito: the
  app-wide ones; its games are played with the mouse.)
- **Type and shape**: system font (base.css); the app's name 1.25rem bold, a screen's title 1.2rem,
  Settings headings 1.1rem, small text 0.85rem; buttons and fields 0.5rem corners, cards and dialogs
  0.75rem; content in a centered column on a phone; on a PC a screen may use the width (more
  columns, a side panel) where that helps, lists and settings still read best at about 44rem.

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
artifacts; see the workflow's header. Desktop releases (signed, published, the installed apps update from
them): `app-release.yml`, see "Desktop updates". Needs the app's `scripts/desktop.sh packages` and
`scripts/portable-readme.txt`; the Windows program is `src-tauri/target/release/<name in lower case>.exe`.

## Desktop updates

The desktop app updates itself from the app's GitHub releases, with the same setting as the web
app (automatic, or after "Update"), and never while it's being used:

- A release (`app-release.yml`, called by the app's "Test and publish" after its tests passed, for
  every push to master, as the web app is published: the desktop app carries its own copy of the
  web app's files, so it gets a change only with a release) builds the packages, signs those
  the app updates from with Tauri's updater key (`tauri signer sign`, in steps of their own: the
  key is never in a build's environment), and publishes them as the latest GitHub Release with a
  `latest.json`. The installed app reads
  `https://github.com/<owner>/<repo>/releases/latest/download/latest.json` (the latest release that
  isn't a draft or pre-release).
- Version: `<year>.<month><day>.<run>` of the release day and the workflow's run number, e.g.
  `2026.1130.7` (`2027.105.12` on January 5th; semver, which the updater compares; Windows
  installers need numbers). The release fails unless it's higher than the latest release's (the
  apps would ignore it). Only the updater uses it: what people see is the commit's day and hash,
  as in the web app (`2026-11-30 abc1234`): the app's `APP_VERSION`, the release's title,
  `newVersion` (latest.json's `display_version`; not `name`, which Tauri's updater reads as the
  version). `release` is the installed release's number, not for showing.
- The latest 10 releases stay (`keep`), older ones are deleted with their tags.
- Only release builds update themselves: a copy whose version doesn't have that shape (e.g. one
  built locally with `scripts/desktop.sh install`: tauri.conf.json's `0.1.0`) is checked on request
  only, like a portable one.
- Windows, installed by `-setup.exe` (for the current user; the first time by hand from the
  release page): Tauri's updater runs the new installer (with its small progress window).
- Linux, installed by `-install.sh` (`sh <file>`: program, menu entry and icons under `~/.local`;
  the first time by hand): the app downloads the new script (latest.json's `linux-x86_64-installer`,
  Keel's own entry), Tauri's updater verifies its signature, and Keel runs it quietly, for at most
  a minute (it's the same script, run again, that updates by hand). Tauri's own Linux step only
  replaces AppImages.
- Automatic: a new version found (at the start, then every hour) is downloaded in the background
  and installed when the app closes; the next start is the new version. After "Update" (`apply()`):
  installed at once, and the app restarts into it, as on the phone (`settled` is awaited first).
- The portable versions (the `.zip`, the `.tar.gz`), a `.deb`, a program copied elsewhere, a local
  build: never updated and never checked unasked. "Check for updates" tells the new version
  (`newVersion`, `manual` is true), `apply()` opens its release page in the browser (only a page
  of the app's own releases, from the endpoint's repository).
- A debug build (`tauri dev`), and systems the releases don't have (macOS, ARM), do nothing.
- tauri.conf.json's `plugins.updater` is checked when the app starts: without it, without
  `"requireSignedVersion": true`, with an endpoint that isn't https or a `dangerous…` option (in a
  release build), updates are off and `failure` says why; the app starts anyway.

The copy's kind (`keel::updater::mode`): the portable folder next to the program (keel::desktop's
portable mode) makes it portable; otherwise, for a release build, Linux: installed if the program
is `~/.local/bin/<binary>` (the app's crate name, e.g. `discipline`); Windows: if the installer's
`uninstall.exe` is next to it.

Known limits: on Windows, an exit because the user logs off or shuts down can't be told apart from
closing the app (Tauri reports neither), so an automatic update may start its installer then;
Windows ends it with the session and the next start finds the update again. Installing at exit
ends the process on Windows (Tauri's updater exits for the installer): Keel's handler runs after
the plugins the app registers on the builder, but an app's own `RunEvent::Exit` handler (in
`App::run`) doesn't run then.

### Uninstalling (`keel::uninstall`)

With the feature `updater`, Settings → App (`AppSection`) has "Uninstall…" in a copy its installer put
there (`updates.uninstalls`; also one built locally), not in a portable one. It asks first, with "Also
delete its data on this PC" (on), then:

- Linux: removes the program, `applications/<binary>.desktop` and the 32, 128 and 256 px
  `hicolor` icons `<binary>.png`: what the app's `linux-installer-stub.sh` writes. An installer that
  writes more must tell Keel: `keel::uninstall` has the list.
- Windows: starts the installer's `uninstall.exe` quietly as the app exits.
- The data: the system's folders named by the app's identifier (data, config, cache, the webview's),
  as the app exits, and once more right after by a small process of its own (the webview's processes end a
  moment later). Backups and exports are never touched.

The app's `keel-update.json` goes in any case, so Keel's desktop app doesn't update (install) it
again. An app that other apps depend on or that set up more (e.g. starting at login) has
`app.manage(keel::uninstall::UninstallHooks { refuse, exit })`.

### One-time setup (per app)

1. A key pair (keep the private key and its password safe: a lost key means the installed apps
   can't update any more, only a new manual install helps):
   `npx tauri signer generate -w ~/.tauri/<name>.key` (asks for a password). It prints the public
   key, also in `~/.tauri/<name>.key.pub`. One key can serve all apps; then an installer of one
   app, signed for a version, is also a validly signed package for another app at that same
   version (each app only ever reads its own repository's releases, so that takes a manipulated
   `latest.json`, which HTTPS to GitHub rules out); one key per app avoids even that.
2. In the app's GitHub repository, Settings -> Secrets and variables -> Actions:
   `TAURI_SIGNING_PRIVATE_KEY` (the content of the `.key` file) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
3. `src-tauri/tauri.conf.json`:

   ```jsonc
   "plugins": {
     "updater": {
       "pubkey": "<the content of the .key.pub file>",
       "endpoints": ["https://github.com/<owner>/<repo>/releases/latest/download/latest.json"],
       // required: the signature names the version, a manifest can't pass off an older package as a newer one
       "requireSignedVersion": true
     }
   }
   ```

   The version stays as it is in git (the release sets its own). Not `bundle.createUpdaterArtifacts`:
   the release signs the packages itself.
4. `src-tauri/Cargo.toml`: Keel's features `["sync", "updater"]` (or `["updater"]`), and
   `serde_json = "1"` (with `plugins` in tauri.conf.json, `generate_context!` needs it directly).
   Without step 3 the app still starts, with updates off (`failure` says why). No capabilities:
   Keel's commands are the app's own, and Keel doesn't use the plugin's. An app with a setup of its
   own calls `keel::desktop::setup` in it (as before): that sets the updater up.
5. A job in the app's `.github/workflows/test-and-publish.yml`, after `app` (all its tests, the
   Rust ones too, must pass; the web app is published regardless of the Rust tests):

   ```yaml
     release:
       needs: app
       uses: Matze64x/Keel/.github/workflows/app-release.yml@<commit>
       with:
         name: App
       secrets:
         TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
         TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}
       permissions:
         contents: write
   ```

   No release workflow of its own: its run numbers would be another count, lower than "Test and
   publish"'s (its releases would fail the "higher" check). Running "Test and publish" by hand
   releases again.

   Needs what `app-desktop-builds.yml` needs (`scripts/desktop.sh packages`,
   `scripts/portable-readme.txt`; input `portable: false` builds no portable version, as for Keel's own app). `keel-release` (from the app's node_modules) computes the version,
   checks it against the latest release, sets it in tauri.conf.json for the build, and writes latest.json.
6. `updates.start`'s `settled` also writes the backup file: "Update" restarts the app without
   closing the window, so the workspace's close handler (which writes it) doesn't run:

   ```ts
   const stop = await updates.start(() => workspace.settled().then(() => workspace.flushBackup()));
   ```
7. The Settings dialog and the notice, as for the web app (`updates.supported`, `available`, …),
   showing `APP_VERSION` only (the desktop app's is its release's name); for `updates.manual`,
   "Version {updates.newVersion} available." with a "Download" button (`apply()`), no setting (it
   never updates itself) and no notice (`!updates.manual` in its condition; it never checks unasked).
8. The first release: the next push (or Actions -> Test and publish -> Run workflow). Install it by
   hand once on each PC (from
   the release page); from then on it updates itself.

## Developing

```sh
npm install
npm run test:all   # type check, unit tests, e2e tests (in Docker) against the demo app
npm run demo       # the demo app (demo/), which uses the modules as an app does
# the Rust crate (needs Tauri's system libraries, see .github/workflows/test.yml)
(cd crates/keel && cargo test --all-features && cargo clippy --all-features --all-targets -- -D warnings)
```

The same runs on every push (`.github/workflows/test.yml`).
