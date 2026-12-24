/**
 * Updates of the installed web app (a phone's home screen app, or a browser's). The app runs from
 * the copy its service worker (`sw.ts`) keeps on the device; the web server (GitHub Pages) is only
 * asked for new versions:
 * - `version.json` (not cached) tells whether a newer version is out (`available`);
 * - with automatic updates, the service worker installs it in the background, and it takes over
 *   when the app goes to the background with no dialog open (else at the next start), never while
 *   it's in use;
 * - else the service worker refuses to install it until the user taps "Update" (`apply`), which
 *   installs it, waits until all changes are saved and reloads.
 * The service worker's state is watched directly (not through workbox-window's events, which stop
 * after a few refused installs). In the dev server nothing happens.
 *
 * The desktop app (Tauri) updates from the app's GitHub releases instead (the Rust crate's
 * `keel::updater`, feature `updater`), with the same setting and interface:
 * - installed by its installer, it checks as the web app does; with automatic updates it downloads
 *   a new version in the background and installs it when the app exits (the next start is the new
 *   version); otherwise "Update" (`apply`) installs it and restarts the app;
 * - an app that runs on with its window hidden (`background`: Keel's desktop app) checks also while
 *   hidden, and with automatic updates installs a downloaded update as soon as the app says it's a
 *   good moment (hidden, nothing going on), restarting hidden;
 * - a portable copy (or one installed another way, e.g. a .deb, or built locally) never updates itself and never
 *   checks by itself: `check()` on request tells whether a newer version is out (`manual`,
 *   `newVersion`), and `apply()` opens its download page;
 * - a debug build, or an app built without the feature, does nothing (`supported` stays false).
 *
 * Needs, in the app: vite-plugin-pwa with `strategies: 'injectManifest'`, `injectRegister: false`
 * and a service worker that calls `startServiceWorker` (`keel/updates/sw`); the `appVersion` Vite
 * plugin (`keel/updates/vite`), which also writes `version.json`.
 */
import { set } from '../kv';
import { log } from '../log';
import type * as Desktop from './desktop';
import type { UpdatePolicy } from './policy';
import { updateStatus } from './status';

export { STALE_POLICY_MS, type UpdatePolicy } from './policy';
export type { DesktopUpdateMode } from './desktop';

/** Set by the `appVersion` Vite plugin (`keel/updates/vite`) */
declare const __APP_VERSION__: string;

/** How often to ask for a new version while the app is open (also when it comes back to the front) */
const CHECK_EVERY_MS = 60 * 60 * 1000;
/** How long "Update" waits for the new version to download and install */
const INSTALL_TIMEOUT_MS = 60_000;
/** How often "Update" asks again meanwhile: right after a release, the server (a CDN) may still
 * have the old service worker for a while although version.json is new already */
const RETRY_EVERY_MS = 3000;
/** How long after the new version is active the page reloads anyway, without a controller change */
const SWITCH_FALLBACK_MS = 3000;
/** How long "Update" waits at most for the app's changes to be saved before switching */
const SETTLE_TIMEOUT_MS = 30_000;
/** How long a step of "Update" that can't hold it up for good (storing the policy) may take */
const STEP_TIMEOUT_MS = 5000;
/** How long the new version may take to take over after "Update"; then the page reloads anyway */
const SWITCH_TIMEOUT_MS = 15_000;
/** How long the switch to a new version waits at most for the log to be saved */
const LOG_FLUSH_MS = 500;
/** Desktop, in the background: how often a downloaded update asks whether it may install now */
const RESTART_ASK_EVERY_MS = 60_000;

/** The app's version: the day and commit it was built from, e.g. "2026-11-25 92e6f68" */
export const APP_VERSION = __APP_VERSION__;

/** The desktop app (Tauri) */
const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export interface UpdatesOptions {
	/**
	 * IndexedDB key of the update policy (Keel's shared store (src/kv), which all apps on one origin
	 * share, e.g. github.io: prefix it with the app's name). The same as the service worker's.
	 * Never change it: the installed app's service worker reads the stored policy by this key.
	 */
	readonly policyKey: string;
	/** The app's update setting: automatic (true) or after "Update" (false) */
	readonly isAutomatic: () => boolean;
	/** Changes the app's update setting (`Updates.setAutomatic`) */
	readonly setAutomatic: (auto: boolean) => void;
	/**
	 * Desktop: the app runs on with its window hidden (Keel's desktop app). It checks also while
	 * hidden, and with automatic updates installs a downloaded update once `mayRestart` says so (its
	 * window is hidden and nothing is going on), restarting hidden; else when it exits, as any app.
	 */
	readonly background?: { readonly mayRestart: () => boolean | Promise<boolean> };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** `promise`, or a rejection with `message` after `ms` */
function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), Math.max(0, ms))));
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** What "Update" says when the new version doesn't arrive: a browser can't download it again until the app restarts */
const NOT_ARRIVED = 'the new version didn’t arrive. Try again, or close the app and open it again.';

/**
 * Resolves with the registration's waiting worker once there is one; null after `timeout` ms, or as
 * soon as an install fails (a download broke off: worth asking again at once) while none is installing.
 */
function waitingWorker(registration: ServiceWorkerRegistration, timeout: number): Promise<ServiceWorker | null> {
	return new Promise((resolve) => {
		const done = (worker: ServiceWorker | null) => {
			clearTimeout(timer);
			clearInterval(poll);
			registration.removeEventListener('updatefound', onFound);
			resolve(worker);
		};
		const check = () => {
			if (registration.waiting) done(registration.waiting);
		};
		const watch = (worker: ServiceWorker | null) =>
			worker?.addEventListener('statechange', () => {
				check();
				if (worker.state === 'redundant' && !registration.installing && !registration.waiting) done(null);
			});
		const onFound = () => watch(registration.installing);
		registration.addEventListener('updatefound', onFound);
		watch(registration.installing);
		// (also catches a worker that installed before we listened)
		const poll = setInterval(check, 500);
		const timer = setTimeout(() => done(null), timeout);
		check();
	});
}

/** The app's updates: one per app (e.g. `export const updates = new Updates({ … })`), `start`ed when it starts */
export class Updates {
	/** Updates are handled here: the installed web app (with its service worker), or a desktop app built with keel::updater */
	supported = $state(false);
	/** A newer version is out (or already downloaded) */
	available = $state(false);
	/** Checking or updating right now */
	busy = $state(false);
	/** Updating right now (after "Update": downloading, then switching; desktop: installing, then restarting) */
	updating = $state(false);
	/** When the last successful check finished (ms), or null */
	checked = $state<number | null>(null);
	failure = $state<string | null>(null);
	/** The new version's name, once a check found one: its day and commit (desktop: a release without
	 * them, its number) */
	newVersion = $state<string | null>(null);
	/** Desktop: the installed release's number, e.g. "2026.1130.7" (null in the web app). Not for
	 * showing: APP_VERSION is its day and commit, as in the web app */
	release = $state<string | null>(null);
	/**
	 * Desktop: this copy doesn't update itself (the portable version, or installed another way):
	 * it checks only on request, and `apply()` opens the new version's download page ("Download"
	 * rather than "Update")
	 */
	manual = $state(false);
	/** Desktop: the app's name, if it can uninstall itself (its installer put it there; not a portable copy), else null */
	uninstalls = $state<string | null>(null);

	readonly #options: UpdatesOptions;
	#registration: ServiceWorkerRegistration | undefined;
	#settled: () => Promise<void> = async () => {};
	/** The desktop app's updater (keel::updater), once started */
	#desktop: typeof Desktop | undefined;
	/** Desktop: the background download of the update found (automatic updates) */
	#preparing: Promise<void> | undefined;
	/** Desktop, automatic updates: an update is downloaded, to install */
	#downloaded = false;

	constructor(options: UpdatesOptions) {
		updateStatus.version = APP_VERSION;
		this.#options = options;
	}

	/**
	 * Registers the service worker and starts checking. `settled` waits until all changes are saved
	 * (the web app reloads, the desktop app restarts after "Update"); in the desktop app that includes
	 * the backup file, which a restart doesn't write as closing the window does:
	 * `() => workspace.settled().then(() => workspace.flushBackup())`.
	 */
	async start(settled: () => Promise<void>): Promise<() => void> {
		this.#settled = settled;
		if (isDesktop) return this.#startDesktop();
		// (no service worker in development, nor in the build the e2e tests use, VITE_E2E: only the
		// published builds' tests have one)
		if (!import.meta.env.PROD || import.meta.env['VITE_E2E'] || !('serviceWorker' in navigator)) return () => {};
		this.supported = true;
		// a home screen app's storage is kept anyway; for a browser tab, ask to keep it too
		void navigator.storage?.persist?.().catch(() => false);
		await this.#savePolicy(false);
		// (what the service worker does while a new version installs: the log tells where an update stops)
		navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
			const data = event.data as { type?: unknown; text?: unknown } | null;
			if (data?.type === 'KEEL_SW_LOG' && typeof data.text === 'string') log.info('updates', `Service worker: ${data.text.slice(0, 300)}`);
		});
		const { registerSW } = await import('virtual:pwa-register');
		registerSW({
			immediate: true,
			onRegisteredSW: (_url, registration) => {
				this.#registration = registration;
				if (registration?.waiting) {
					log.info('updates', 'A new version is installed and waiting');
					this.available = true;
				}
				void this.check();
			},
			onNeedRefresh: () => {
				log.info('updates', 'A new version is installed and waiting');
				this.available = true;
			},
			onRegisterError: (e: unknown) => log.error('updates', `The service worker can’t register: ${errorText(e)}`),
		});
		const onVisibility = () => {
			if (document.visibilityState === 'hidden') {
				// out of sight: a good moment for an automatic update, unless something is being edited
				if (this.#options.isAutomatic() && this.#registration?.waiting && !document.querySelector('dialog[open]')) {
					log.info('updates', 'Switching to the new version (automatic, the app is in the background)');
					void this.#switch().catch((e: unknown) => log.warn('updates', `Can’t switch now: ${errorText(e)}`));
				}
			} else {
				this.#checkIfDue();
			}
		};
		return this.#checkRegularly(onVisibility);
	}

	/** Checks every CHECK_EVERY_MS while visible (in the background: also while hidden), and when the app comes back after that long */
	#checkRegularly(onVisibility: () => void = () => this.#checkIfDue()) {
		document.addEventListener('visibilitychange', onVisibility);
		const timer = setInterval(() => (this.#options.background || document.visibilityState === 'visible') && void this.check(), CHECK_EVERY_MS);
		return () => {
			document.removeEventListener('visibilitychange', onVisibility);
			clearInterval(timer);
		};
	}

	#checkIfDue() {
		if (document.visibilityState === 'visible' && (this.checked === null || Date.now() - this.checked > CHECK_EVERY_MS)) void this.check();
	}

	async #startDesktop(): Promise<() => void> {
		const desktop = await import('./desktop');
		const status = await desktop.status();
		log.info('updates', status ? `Desktop app ${APP_VERSION}, updates: ${status.mode}` : 'Desktop app without updates');
		if (status?.uninstalls) this.uninstalls = status.name;
		if (!status || status.mode === 'development' || status.mode === 'unsupported') return () => {};
		this.#desktop = desktop;
		this.release = status.version;
		this.manual = status.mode !== 'installed';
		this.supported = true;
		// (the app's tauri.conf.json: shown, and nothing checked)
		if (status.problem) {
			log.warn('updates', `Updates are off: ${status.problem}`);
			this.failure = status.problem;
			return () => {};
		}
		// (a copy that doesn't update itself never checks unasked)
		if (this.manual) return () => {};
		void this.check();
		const stop = this.#checkRegularly();
		if (!this.#options.background) return stop;
		const asking = setInterval(() => void this.#installInBackground(desktop), RESTART_ASK_EVERY_MS);
		return () => {
			stop();
			clearInterval(asking);
		};
	}

	/** Asks for a new version. Returns whether one is available. */
	async check(): Promise<boolean> {
		if (!this.supported || this.busy) return this.available;
		if (this.#desktop) return this.#checkDesktop(this.#desktop);
		this.busy = true;
		this.failure = null;
		try {
			const response = await fetch(`${import.meta.env.BASE_URL}version.json`, { cache: 'no-store' });
			if (!response.ok) throw new Error(`the server answered ${response.status}`);
			const { version } = (await response.json()) as { version?: unknown };
			this.available = Boolean(this.#registration?.waiting) || (typeof version === 'string' && version !== APP_VERSION);
			this.newVersion = this.available && typeof version === 'string' && version !== APP_VERSION ? version : null;
			log.info('updates', this.available ? `New version found: ${this.newVersion ?? 'installed, waiting'}` : `Up to date (${APP_VERSION})`);
			Object.assign(updateStatus, { available: this.available, newVersion: this.newVersion });
			// (automatic: lets the service worker download it now; else it refuses anyway)
			// (a download that doesn't answer doesn't keep the app checking for good)
			if (this.available && this.#options.isAutomatic() && this.#registration)
				await within(this.#registration.update(), INSTALL_TIMEOUT_MS, 'the new version’s download doesn’t answer').catch((e: unknown) => log.warn('updates', errorText(e)));
			this.checked = Date.now();
		} catch (e) {
			// offline or the server is unreachable: fine, the app keeps running as it is
			this.checked = null;
			this.failure = navigator.onLine ? `Can’t check for updates: ${e instanceof Error ? e.message : String(e)}` : 'Offline: can’t check for updates.';
			log.warn('updates', this.failure);
		} finally {
			this.busy = false;
		}
		return this.available;
	}

	async #checkDesktop(desktop: typeof Desktop): Promise<boolean> {
		this.busy = true;
		this.failure = null;
		try {
			const found = await desktop.check();
			this.available = found !== null;
			if (!found) this.#downloaded = false;
			// (as the web app names its versions; the release's number for a release without it)
			this.newVersion = found ? (found.display ?? found.version) : null;
			// (the window logs the check, by the versions' names; the Rust side downloading and installing)
			log.info('updates', found ? `New version found: ${found.display ?? found.version}` : `Up to date (${APP_VERSION})`);
			Object.assign(updateStatus, { available: this.available, newVersion: this.newVersion });
			this.checked = Date.now();
			if (found && !this.manual && this.#options.isAutomatic()) void this.#prepare(desktop);
		} catch (e) {
			this.checked = null;
			this.failure = navigator.onLine ? errorText(e) : 'Offline: can’t check for updates.';
			log.warn('updates', `Check failed: ${this.failure}`);
		} finally {
			this.busy = false;
		}
		return this.available;
	}

	/** Desktop, automatic updates: downloads the update now, and installs it when the app exits */
	#prepare(desktop: typeof Desktop): Promise<void> {
		this.#preparing ??= (async () => {
			try {
				await desktop.download();
				await desktop.installOnExit(this.#options.isAutomatic());
				this.#downloaded = true;
			} catch (e) {
				this.failure = errorText(e);
				log.warn('updates', `Download failed: ${this.failure}`);
			} finally {
				this.#preparing = undefined;
			}
		})();
		return this.#preparing;
	}

	/**
	 * Installs the new version (if it isn't yet) and switches to it: the app reloads (desktop: it
	 * restarts). A desktop copy that doesn't update itself (`manual`) opens the download page instead.
	 */
	async apply(): Promise<void> {
		if (this.#desktop) return this.#applyDesktop(this.#desktop);
		const registration = this.#registration;
		if (!this.supported || this.busy || !registration) return;
		this.busy = true;
		this.updating = true;
		this.failure = null;
		log.info('updates', `Updating to ${this.newVersion ?? 'the new version'}`);
		try {
			if (!registration.waiting) {
				// (a storage that doesn't answer doesn't hold it up: then the next steps say what's wrong)
				await within(this.#savePolicy(true), STEP_TIMEOUT_MS, 'storing the update setting takes too long').catch((e: unknown) => log.warn('updates', errorText(e)));
				// asks until it's there: the server may still have the old service worker for a while
				// after a release, and a download can break off (each refused or failed try is gone)
				const deadline = Date.now() + INSTALL_TIMEOUT_MS;
				while (!registration.waiting) {
					const left = deadline - Date.now();
					if (left <= 0) throw new Error(NOT_ARRIVED);
					const tried = Date.now();
					// (a download that never answers holds up every later one in the browser, until the app
					// restarts: it's waited for only until the deadline, as seen on phones)
					const answered = await within(
						registration.update().then(
							() => true,
							() => true,
						),
						left,
						'',
					).catch(() => false);
					if (!answered) {
						const state = (worker: ServiceWorker | null) => worker?.state ?? 'none';
						log.warn('updates', `The new version’s download doesn’t answer (installing: ${state(registration.installing)}, waiting: ${state(registration.waiting)}, active: ${state(registration.active)})`);
						throw new Error(NOT_ARRIVED);
					}
					// (a failed try ends early: still at most one every RETRY_EVERY_MS, each may download the whole app)
					if (!(await waitingWorker(registration, Math.min(deadline - Date.now(), RETRY_EVERY_MS)))) await sleep(tried + RETRY_EVERY_MS - Date.now());
				}
				log.info('updates', 'The new version is installed');
			}
			if (!(await this.#switch(true))) throw new Error('no new version to switch to.');
		} catch (e) {
			this.failure = `Can’t update: ${e instanceof Error ? e.message : String(e)}`;
			log.warn('updates', this.failure);
			this.busy = false;
			this.updating = false;
		}
	}

	async #applyDesktop(desktop: typeof Desktop): Promise<void> {
		if (!this.supported || this.busy) return;
		this.failure = null;
		if (this.manual) {
			log.info('updates', 'Opening the new version’s download page');
			await desktop.openPage().catch((e: unknown) => (this.failure = errorText(e)));
			return;
		}
		await this.#installDesktop(desktop, false);
	}

	/** Desktop, in the background: installs a downloaded update now if the app says it may restart (hidden) */
	async #installInBackground(desktop: typeof Desktop): Promise<void> {
		const background = this.#options.background;
		if (!background || !this.#downloaded || this.busy || !this.#options.isAutomatic()) return;
		const may = () => Promise.resolve(background.mayRestart()).catch(() => false);
		if (!(await may())) return;
		// (one try per version: a release that still finds itself newer after the restart mustn't
		// restart the app unseen again and again)
		const key = `${this.#options.policyKey}-background-install`;
		const version = this.newVersion ?? '';
		const tried = (() => {
			try {
				return localStorage.getItem(key);
			} catch {
				return null;
			}
		})();
		if (tried === version) return;
		// (a failed install waits for the next check, which downloads it again)
		this.#downloaded = false;
		try {
			localStorage.setItem(key, version);
		} catch {
			// (without storage: no guard, but no harm either)
		}
		log.info('updates', `Installing ${version || 'the new version'} in the background`);
		await this.#installDesktop(desktop, true, may);
	}

	/** Installs the update and restarts the app into it (`hidden`: in the background, if `may` still says so right before) */
	async #installDesktop(desktop: typeof Desktop, hidden: boolean, may: () => Promise<boolean> = async () => true): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.updating = true;
		try {
			// (the app restarts: a change being saved must be done)
			await this.#settled();
			await this.#preparing;
			// (the log's lines so far are kept; a storage that doesn't answer never holds up the update)
			await log.flushWithin(LOG_FLUSH_MS);
			if (!(await may())) {
				// (asked again: the window was shown meanwhile, or other work began; the next ask tries again)
				this.#downloaded = true;
				this.busy = false;
				this.updating = false;
				return;
			}
			await desktop.install(hidden);
		} catch (e) {
			// (keel::updater's messages say what failed)
			this.failure = errorText(e);
			log.warn('updates', `Install failed: ${this.failure}`);
			this.busy = false;
			this.updating = false;
		}
	}

	/**
	 * Desktop: uninstalls the app and exits it; `deleteData`: with its data on this PC. Its changes
	 * are saved first (the backup file stays). Comes back only if it fails (throws what's wrong, for the user).
	 */
	async uninstall(deleteData: boolean): Promise<void> {
		log.info('updates', `Uninstalling${deleteData ? ' with the data' : ''}`);
		const desktop = await import('./desktop');
		try {
			await within(this.#settled(), SETTLE_TIMEOUT_MS, 'The app’s changes aren’t saved yet. Try again in a moment.');
		} catch (e) {
			// (data to delete anyway, e.g. unreadable, doesn't keep the app installed)
			if (!deleteData) throw e;
			log.warn('updates', `Uninstalling without saving: ${errorText(e)}`);
		}
		await log.flushWithin(LOG_FLUSH_MS);
		await desktop.uninstall(deleteData);
	}

	/** The update setting (the app's, read through `isAutomatic`): new versions automatically, or after "Update" */
	get automatic(): boolean {
		return this.#options.isAutomatic();
	}

	/** Changes the update setting */
	async setAutomatic(auto: boolean): Promise<void> {
		log.info('updates', `Updates set to ${auto ? 'automatic' : 'after “Update”'}`);
		this.#options.setAutomatic(auto);
		const desktop = this.#desktop;
		if (desktop) {
			if (this.manual || !this.available) return;
			// (automatic: installs when the app exits; else only after "Update")
			if (auto) await this.#prepare(desktop);
			else await desktop.installOnExit(false).catch((e: unknown) => (this.failure = errorText(e)));
			return;
		}
		await this.#savePolicy(false);
		if (auto && this.available && this.#registration) await within(this.#registration.update(), INSTALL_TIMEOUT_MS, 'the new version’s download doesn’t answer').catch((e: unknown) => log.warn('updates', errorText(e)));
	}

	/**
	 * Lets the waiting version take over; the page reloads then (also if a newer version replaced it
	 * and doesn't either; `asked`, after "Update": also if it doesn't take over in time). False if
	 * there is none.
	 */
	async #switch(asked = false): Promise<boolean> {
		// (a reload must not cut off a change being saved)
		await within(this.#settled(), SETTLE_TIMEOUT_MS, 'the app’s changes aren’t saved yet. Try again in a moment.');
		const registration = this.#registration;
		const first = registration?.waiting;
		if (!registration || !first) return false;
		let reloading = false;
		// (the reload ends the page: the log is saved first, briefly)
		const reload = (why: string) => {
			if (reloading) return;
			reloading = true;
			log.info('updates', why);
			void log.flushWithin(LOG_FLUSH_MS).then(() => window.location.reload());
		};
		// reload once it's fully active and controls the page (WebKit reports the new controller while
		// it's still activating, and a reload then can still get the old version); a page the old
		// version never controlled, e.g. the first session after installing, sees no controllerchange:
		// then shortly after the activation
		let activated = false;
		let controlled = false;
		const ready = () => activated && controlled && reload('Switching to the new version (reload)');
		navigator.serviceWorker.addEventListener(
			'controllerchange',
			() => {
				controlled = true;
				ready();
			},
			{ once: true },
		);
		const follow = (worker: ServiceWorker) => {
			const onState = () => {
				if (worker.state === 'activated' && !activated) {
					activated = true;
					ready();
					setTimeout(() => reload('Switching to the new version (reload, no controller change)'), SWITCH_FALLBACK_MS);
				} else if (worker.state === 'redundant') {
					worker.removeEventListener('statechange', onState);
					// (a newer version replaced it, e.g. two releases close together: that one takes over)
					void waitingWorker(registration, SWITCH_FALLBACK_MS).then((next) => {
						if (next && next !== worker) follow(next);
						else reload('The new version was replaced: reloading');
					});
				}
			};
			worker.addEventListener('statechange', onState);
			worker.postMessage({ type: 'SKIP_WAITING' });
			onState();
		};
		// (after "Update": never "Updating…" for good, the browser may not activate it. Not for an
		// automatic switch in the background: a page frozen there would reload once the user is back)
		if (asked) setTimeout(() => reload('The new version didn’t take over in time: reloading anyway'), SWITCH_TIMEOUT_MS);
		follow(first);
		return true;
	}

	/** What the service worker reads before installing a new version */
	async #savePolicy(approved: boolean): Promise<void> {
		const policy: UpdatePolicy = { auto: this.#options.isAutomatic(), approved, stored: Date.now() };
		await set(this.#options.policyKey, policy).catch(() => undefined);
	}
}
