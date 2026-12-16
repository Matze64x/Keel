/**
 * The settings that are Keel's rather than the app's: the Updates choice and (desktop) the backup
 * file. Keel's desktop app shows and changes them for every app and device, so on desktop they live
 * in `keel-settings.json` in the app's data folder (the crate's `desktop::settings`), which Keel
 * changes while the app is closed. A phone's are changed by Keel over sync (keel/sync's `keel`
 * message, phone-sync's `settings` option).
 *
 * The app's own settings (`own`) stay where they were and are kept in step: they're the mirror a
 * start reads synchronously, and the upgrade path. A desktop app's first start with this version
 * writes the file from them; a later start takes what's in the file (Keel may have changed it
 * meanwhile) into them. Nothing is cleared.
 *
 * `keel-settings.json`: `{ "updates": "auto" | "ask", "backupPath": string | null, "backupSetAt": ms }`
 * (when the backup file was chosen), and whatever fields a newer version adds (kept as they are).
 *
 * Await `load()` before `workspace.start()` and `updates.start()`: both read these settings then.
 */
import { log } from '../log';
import { isDesktop } from '../desktop/tauri';
import { errorMessage } from '../ui/errors';

export type UpdatesChoice = 'auto' | 'ask';

export interface KeelSettingValues {
	readonly updates: UpdatesChoice;
	readonly backupPath: string | null;
}

export interface KeelSettingsOptions {
	/** The app's own settings (e.g. its localStorage settings): read at the start, kept in step */
	readonly own: {
		get(): KeelSettingValues;
		set(values: KeelSettingValues): void;
	};
	/** The desktop file (default: the crate's commands on desktop, none in a browser); a test passes its own */
	readonly file?: SettingsFile | null;
	/** When a failed write is tried again (default 5 s, 30 s, then every minute) */
	readonly retryMs?: readonly number[];
}

export interface SettingsFile {
	read(): Promise<string | null>;
	write(text: string): Promise<void>;
}

const tauriFile: SettingsFile = {
	read: () => invoke<string | null>('keel_settings_read'),
	write: (text) => invoke('keel_settings_write', { text }),
};

const isChoice = (v: unknown): v is UpdatesChoice => v === 'auto' || v === 'ask';

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<T>(command, args);
}

export class KeelSettings {
	updates = $state<UpdatesChoice>('auto');
	backupPath = $state<string | null>(null);
	/** Why the desktop file couldn't be read or saved (the app's own settings still work) */
	problem = $state<string | null>(null);
	readonly #own: KeelSettingsOptions['own'];
	readonly #store: SettingsFile | null;
	/** The file's object as read (fields a newer version wrote are written back as they were) */
	#file: Record<string, unknown> = {};
	/** When the backup file was chosen in this app, this run (null: not; Keel's choice stays) */
	#backupSetAt: number | null = null;
	#saving: Promise<unknown> = Promise.resolve();
	/** A failed write is tried again after these (then every last one) while the app runs */
	readonly #retryMs: readonly number[];
	#retry: ReturnType<typeof setTimeout> | undefined;
	#failures = 0;

	constructor(options: KeelSettingsOptions) {
		this.#own = options.own;
		this.#store = options.file === undefined ? (isDesktop ? tauriFile : null) : options.file;
		this.#retryMs = options.retryMs ?? [5_000, 30_000, 60_000];
		const own = options.own.get();
		this.updates = isChoice(own.updates) ? own.updates : 'auto';
		this.backupPath = own.backupPath || null;
	}

	/**
	 * Desktop: reads `keel-settings.json` (or writes it from the app's own settings, the first time).
	 * Await it before starting what reads the settings (`Updates.start`). Never throws.
	 */
	async load(): Promise<void> {
		if (!this.#store) return;
		try {
			const text = await this.#store.read();
			if (text === null) {
				log.info('settings', 'Keel’s settings moved to keel-settings.json');
				await this.#write();
				return;
			}
			const file = JSON.parse(text) as Record<string, unknown>;
			this.#file = file;
			const updates = isChoice(file['updates']) ? file['updates'] : this.updates;
			const backupPath = typeof file['backupPath'] === 'string' && file['backupPath'] !== '' ? file['backupPath'] : file['backupPath'] === null ? null : this.backupPath;
			if (updates !== this.updates || backupPath !== this.backupPath) {
				log.info('settings', `Keel’s settings changed while the app was closed: updates ${updates}, backup ${backupPath ?? 'off'}`);
				if (backupPath !== this.backupPath) this.#backupChangedWhileClosed = true;
				this.updates = updates;
				this.backupPath = backupPath;
				this.#own.set({ updates, backupPath });
			}
		} catch (e) {
			// (rewritten from the app's own settings, which are the last known values)
			log.warn('settings', `keel-settings.json can’t be read (${errorMessage(e)}): written anew from the app’s settings`);
			await this.#write();
		}
	}

	async setUpdates(updates: UpdatesChoice): Promise<void> {
		if (!isChoice(updates)) return;
		this.updates = updates;
		await this.#changed();
	}

	async setBackupPath(backupPath: string | null): Promise<void> {
		this.backupPath = backupPath || null;
		// (Keel shows the file's time as "last written" only if it's newer than this)
		this.#backupSetAt = Date.now();
		this.#file = { ...this.#file, backupSetAt: this.#backupSetAt };
		await this.#changed();
	}

	/**
	 * What `createSync`'s `settings` option takes: Keel's change of a phone's Updates choice goes
	 * through the app's `Updates` (which tells the service worker), not around it.
	 */
	forSync(updates: { setAutomatic(auto: boolean): Promise<void> }): {
		readonly updates: UpdatesChoice;
		setUpdates(updates: UpdatesChoice): Promise<void>;
		readonly backupPath: string | null;
		setBackupPath(path: string | null): Promise<void>;
	} {
		const settings = this;
		return {
			get updates() {
				return settings.updates;
			},
			setUpdates: (choice) => updates.setAutomatic(choice === 'auto'),
			get backupPath() {
				return settings.backupPath;
			},
			setBackupPath: (path) => settings.setBackupPath(path),
		};
	}

	/** The backup path changed while the app was closed (Keel's desktop app set it) */
	#backupChangedWhileClosed = false;

	/** keel/workspace's `backupPath` option */
	readonly backupPathSetting = {
		get: (): string | null => this.backupPath,
		set: (path: string | null): void => void this.setBackupPath(path),
		changedWhileClosed: (): boolean => this.#backupChangedWhileClosed,
	};

	async #changed(): Promise<void> {
		this.#own.set({ updates: this.updates, backupPath: this.backupPath });
		if (this.#store) await this.#write();
	}

	/**
	 * Writes the file (the latest values). A failure is tried again while the app runs: until it's
	 * written, the next start would take the file's older values (the file wins at a start).
	 */
	#write(): Promise<unknown> {
		const store = this.#store!;
		clearTimeout(this.#retry);
		this.#saving = this.#saving
			.then(async () => {
				// (read anew first: Keel's desktop app writes its own fields there too, e.g. "Let Keel
				// sync" or how the devices reach this PC, also while the app runs)
				// (a failed read fails the write: tried again, rather than writing an old copy)
				const text = await store.read();
				let fresh: Record<string, unknown> | null = null;
				try {
					const parsed: unknown = text === null ? null : JSON.parse(text);
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fresh = parsed as Record<string, unknown>;
				} catch {
					// (damaged: written anew from what the app knows)
				}
				const backupSetAt = this.#backupSetAt;
				this.#file = { ...(fresh ?? this.#file), ...(backupSetAt === null ? {} : { backupSetAt }) };
				await store.write(JSON.stringify({ ...this.#file, updates: this.updates, backupPath: this.backupPath }));
			})
			.then(() => {
				this.problem = null;
				this.#failures = 0;
			})
			.catch((e: unknown) => {
				this.problem = `keel-settings.json can’t be saved: ${errorMessage(e)}`;
				const wait = this.#retryMs[Math.min(this.#failures++, this.#retryMs.length - 1)]!;
				log.warn('settings', `${this.problem} (tried again in ${Math.round(wait / 1000)} s)`);
				this.#retry = setTimeout(() => void this.#write(), wait);
			});
		return this.#saving;
	}
}
