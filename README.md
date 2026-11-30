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
import { appVersion } from 'keel/updates/vite';

plugins: [
  svelte(),
  // __APP_VERSION__ and version.json, from git; env APP_VERSION replaces it, APP_VERSION_SUFFIX is
  // appended. Also keeps Keel out of the dev server's pre-bundling (optimizeDeps.exclude).
  appVersion('APP'),
  VitePWA({ strategies: 'injectManifest', srcDir: 'src/sw', filename: 'sw.ts', registerType: 'prompt', injectRegister: false, /* … */ }),
],
```

The service worker (`src/sw/sw.ts`):

```ts
import { startServiceWorker } from 'keel/updates/sw';
startServiceWorker({ policyKey: 'app-update-policy-v1' });
```

The page:

```ts
import { APP_VERSION, Updates } from 'keel/updates';

export const updates = new Updates({
  // the same as the service worker's. Never change it: an app moving to Keel keeps its old key, or
  // the installed version finds no policy and installs the next one without asking
  policyKey: 'app-update-policy-v1',
  isAutomatic: () => settings.updates === 'auto',
  setAutomatic: (auto) => (settings.updates = auto ? 'auto' : 'ask'),
});
// when the app starts; `settled` waits until all changes are saved (the update reloads the page)
const stop = await updates.start(() => workspace.settled());
```

`APP_VERSION` and the page's `__APP_VERSION__` are declared in Keel: an app needs no declaration of
its own. `idb-keyval` and `workbox-*` come with Keel.

`updates` has `supported`, `available`, `busy`, `updating`, `checked` and `failure` (reactive), and
`check()`, `apply()` and `setAutomatic(auto)`.

For e2e tests, `src/updates/update-server.mjs <port> <base> <dir>` serves two published builds
(`<dir>/first`, `<dir>/next`) and switches between them on request; see its header and Keel's own
`tests/e2e/updates.spec.ts`.

## Developing

```sh
npm install
npm run test:all   # type check, unit tests, e2e tests (in Docker) against the demo app
npm run demo       # the demo app (demo/), which uses the modules as an app does
```
