/**
 * Keel updates this PC's apps while they're closed (app/src-tauri `keel_app_update_*`, with the
 * app's own releases, key and installer): it checks now and then, installs at once for an app set to
 * Automatic updates, and offers "Update" for one set to Manual. An open app updates itself. The
 * update brings the new version's Keel module: Keel syncs the app's data with it at once.
 */
import { log } from 'keel/log';
import { errorMessage } from 'keel/ui';
import type { InstalledApp } from './apps';

/** A newer version (keel::updater's `Found`) */
export interface FoundUpdate {
	readonly version: string;
	/** The commit's day and hash, as the apps show their version (null: not given) */
	readonly display: string | null;
}

/** How often the apps' releases are asked */
export const CHECK_EVERY_MS = 6 * 60 * 60_000;

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** Whether release version `a` (e.g. 2026.1201.3) is newer than `b` */
export function isNewer(a: string, b: string): boolean {
	const parts = (v: string) => v.split('.').map((p) => Number.parseInt(p, 10));
	const [x, y] = [parts(a), parts(b)];
	if (x.some(Number.isNaN) || y.some(Number.isNaN)) return false;
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
	}
	return false;
}

export class AppUpdates {
	/** By identifier: the app's latest release as the apps show their version (e.g. "2026-12-15 9744003"), installed here or not */
	latest = $state.raw<Readonly<Record<string, string>>>({});
	/** By identifier: the newer version found */
	found = $state.raw<Readonly<Record<string, FoundUpdate>>>({});
	/** The apps being updated now */
	installing = $state.raw<ReadonlySet<string>>(new Set());
	readonly #invoke: Invoke;
	readonly #reload: () => Promise<void>;
	readonly #installed: (identifier: string) => Promise<void>;
	/** The last failure logged per app (a failing check isn't logged again each time) */
	readonly #logged = new Map<string, string>();
	/** The apps whose automatic update failed: not tried again until the next check */
	readonly #failed = new Set<string>();
	/** No automatic update starts while this says so (Keel is installing its own update and restarts) */
	paused: () => boolean = () => false;

	/**
	 * `installed`: after an update, Keel starts syncing the app's data in its place anew, with the new
	 * version's Keel module, which came with the update
	 */
	constructor(invoke: Invoke, reload: () => Promise<void>, installed: (identifier: string) => Promise<void> = async () => undefined) {
		this.#invoke = invoke;
		this.#reload = reload;
		this.#installed = installed;
	}

	/** Whether Keel can update the app (an installed copy that tells Keel how) */
	static updatable(app: InstalledApp): boolean {
		return app.update !== null && app.update !== undefined && app.update.problem === null;
	}

	/** The newer version found for the app (null: none, or it's installed already, e.g. it updated itself) */
	newerFor(app: InstalledApp): FoundUpdate | null {
		const found = this.found[app.identifier];
		return found && app.update && isNewer(found.version, app.update.version) ? found : null;
	}

	/** Asks each updatable app's releases for a newer version (false: a check failed, e.g. offline) */
	async check(apps: readonly InstalledApp[]): Promise<boolean> {
		this.#failed.clear();
		let ok = true;
		for (const app of apps.filter(AppUpdates.updatable)) {
			try {
				const found = await this.#invoke<FoundUpdate | null>('keel_app_update_check', { identifier: app.identifier });
				const { [app.identifier]: _, ...rest } = this.found;
				this.found = found ? { ...rest, [app.identifier]: found } : rest;
				if (found && !_) log.info('keel', `${app.name} ${found.version} is out (installed: ${app.update!.version})`);
				this.#logged.delete(app.identifier);
			} catch (e) {
				const message = errorMessage(e);
				if (this.#logged.get(app.identifier) !== message) log.info('keel', `Can’t check ${app.name} for updates: ${message}`);
				this.#logged.set(app.identifier, message);
				ok = false;
			}
		}
		return ok;
	}

	/** When each app's latest release was last asked (ms) */
	readonly #latestAt = new Map<string, number>();

	/**
	 * Asks the apps' releases for their latest version (for the phones: they tell Keel theirs; false:
	 * a check failed). `since`: only an app not asked since then.
	 */
	async checkLatest(identifiers: readonly string[], since = Infinity): Promise<boolean> {
		let ok = true;
		for (const identifier of identifiers) {
			if ((this.#latestAt.get(identifier) ?? -Infinity) >= since) continue;
			this.#latestAt.set(identifier, Date.now());
			try {
				const found = await this.#invoke<FoundUpdate>('keel_app_latest', { identifier });
				if (found.display && this.latest[identifier] !== found.display) this.latest = { ...this.latest, [identifier]: found.display };
			} catch {
				// (no release, offline, or Keel's own updates are off: the phones' own checks still show)
				ok = false;
			}
		}
		return ok;
	}

	/** Installs the update found for a closed app (throws why not) */
	async install(app: InstalledApp): Promise<void> {
		if (this.installing.has(app.identifier)) return;
		this.installing = new Set([...this.installing, app.identifier]);
		try {
			const version = await this.#invoke<string>('keel_app_update_install', { identifier: app.identifier });
			this.#failed.delete(app.identifier);
			log.info('keel', `Updated ${app.name} to ${version}`);
			const { [app.identifier]: _, ...rest } = this.found;
			this.found = rest;
			await this.#installed(app.identifier).catch(() => undefined);
		} finally {
			this.installing = new Set([...this.installing].filter((id) => id !== app.identifier));
			await this.#reload().catch(() => undefined);
		}
	}

	/** Installs what's found for the closed apps set to Automatic updates */
	async auto(apps: readonly InstalledApp[]): Promise<void> {
		for (const app of apps) {
			if (this.paused()) return;
			if (!this.newerFor(app) || this.installing.has(app.identifier) || this.#failed.has(app.identifier) || app.state !== 'closed' || app.settings?.updates !== 'auto') continue;
			// (Keel logged why; the next check tries again)
			await this.install(app).catch(() => this.#failed.add(app.identifier));
		}
	}
}
