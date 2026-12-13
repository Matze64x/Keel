/**
 * The app's diagnostics log: short lines about what happened (sync connecting, updates checking),
 * for the user to copy and paste when something didn't work. Events only, never the user's data:
 * no habit, transaction or note content, no pairing secrets or tokens. It may name devices and
 * their local addresses. Nothing is ever sent anywhere: the user copies it by hand (`copy()`).
 *
 * Kept on the device (IndexedDB, Keel's shared store (src/kv), under the app's `storageKey`): the
 * newest `LOG_LIMIT` entries. In the desktop app, `text()` adds the Rust side's lines (command
 * `keel_log` of the crate's feature `desktop`), marked `[pc]`.
 *
 * Logging never throws and never waits: a failing storage only means the lines aren't kept.
 */
import { get, set } from '../kv';

export type LogLevel = 'info' | 'warn' | 'error';

/** One line of the log, as stored on users' devices (never change it without a migration) */
export interface LogEntry {
	/** ms since 1970 */
	readonly time: number;
	readonly level: LogLevel;
	/** What it's about, e.g. 'sync', 'updates', 'desktop' */
	readonly area: string;
	readonly message: string;
}

/** What's stored under the app's `storageKey` (on users' devices: never change it without a migration) */
export interface StoredLog {
	readonly entries: readonly LogEntry[];
}

export interface LogOptions {
	/** IndexedDB key, e.g. 'discipline-log-v1' (Keel's shared store, which all apps on one origin share) */
	readonly storageKey: string;
	/** Shown in the header of `text()`, e.g. 'Discipline' */
	readonly appName: string;
	/** The app's version, shown in the header (e.g. keel/updates' `APP_VERSION`) */
	readonly version?: string;
}

/** How many entries are kept (the newest) */
export const LOG_LIMIT = 500;
/** How long after a new entry it's saved (more entries meanwhile are saved together) */
const SAVE_AFTER_MS = 2000;
/** Longer messages are cut (a log line, not a document) */
const MESSAGE_LIMIT = 1000;
const AREA_LIMIT = 32;

/** A line of the desktop app's Rust side (`keel_log`) */
interface RustEntry {
	readonly time: number;
	readonly level: string;
	readonly target: string;
	readonly message: string;
}

const isDesktop = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** "2026-12-01 14:03:12.345" in local time */
export function formatTime(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** One line of `text()`: "2026-12-01 14:03:12.345 info  sync  Connected to Desk" */
export function formatEntry(entry: LogEntry): string {
	return `${formatTime(entry.time)} ${entry.level.padEnd(5)} ${entry.area}  ${entry.message}`;
}

function isEntry(value: unknown): value is LogEntry {
	if (!value || typeof value !== 'object') return false;
	const e = value as Record<string, unknown>;
	return typeof e['time'] === 'number' && Number.isFinite(e['time']) && (e['level'] === 'info' || e['level'] === 'warn' || e['level'] === 'error') && typeof e['area'] === 'string' && typeof e['message'] === 'string';
}

/** The stored entries that are readable (anything else is dropped, never thrown on) */
export function readStored(stored: unknown): LogEntry[] {
	if (!stored || typeof stored !== 'object' || !Array.isArray((stored as { entries?: unknown }).entries)) return [];
	return ((stored as { entries: unknown[] }).entries.filter(isEntry) as LogEntry[]).map(({ time, level, area, message }) => ({ time, level, area, message }));
}

/** The Rust side's area: Keel's module ("keel::sync::pcs" is "sync", "keel::updater" "updates"), else the target */
function rustArea(target: string): string {
	if (target !== 'keel' && !target.startsWith('keel::')) return target;
	const area = target.split('::')[1] ?? 'desktop';
	return area === 'updater' ? 'updates' : area;
}

function where(): string {
	if (isDesktop()) return 'desktop app';
	if (typeof window === 'undefined') return 'unknown';
	const standalone = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
	return standalone ? 'home screen app' : 'browser';
}

function timeZone(): string {
	let name = 'unknown';
	try {
		name = Intl.DateTimeFormat().resolvedOptions().timeZone;
	} catch {
		// (the offset says enough)
	}
	const offset = -new Date().getTimezoneOffset();
	const sign = offset < 0 ? '-' : '+';
	return `${name} (UTC${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)})`;
}

/** The log; apps use the one instance, `log` */
export class Log {
	#entries: LogEntry[] = [];
	#options: LogOptions | null = null;
	#started: Promise<void> | null = null;
	/** The stored entries are loaded (saving waits for it: it would overwrite them) */
	#loaded: Promise<void> = Promise.resolve();
	/** `clear()` was called while the stored entries were loading: they're dropped */
	#clearedWhileLoading = false;
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** Saves one after the other (a later one has all of an earlier one's entries) */
	#saving: Promise<void> = Promise.resolve();

	/**
	 * Loads the kept entries and keeps new ones from now on (call it once, when the app starts).
	 * Entries logged before it are kept too, after the loaded ones.
	 */
	start(options: LogOptions): Promise<void> {
		if (this.#started) return this.#started;
		this.#options = options;
		let loaded = () => {};
		this.#loaded = new Promise<void>((resolve) => (loaded = resolve));
		this.#started = (async () => {
			let stored: LogEntry[] = [];
			try {
				stored = readStored(await get(options.storageKey));
			} catch {
				// (no storage: the log lives in memory only)
			}
			if (this.#clearedWhileLoading) stored = [];
			this.#entries = [...stored, ...this.#entries].slice(-LOG_LIMIT);
			loaded();
			try {
				const flush = () => void this.flush();
				document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush());
				addEventListener('pagehide', flush);
			} catch {
				// (no page: saved after each pause only)
			}
			if (this.#entries.length > stored.length) this.#schedule();
		})();
		return this.#started;
	}

	info(area: string, message: string): void {
		this.#add('info', area, message);
	}

	warn(area: string, message: string): void {
		this.#add('warn', area, message);
	}

	error(area: string, message: string): void {
		this.#add('error', area, message);
	}

	#add(level: LogLevel, area: string, message: string): void {
		try {
			const entry: LogEntry = { time: Date.now(), level, area: String(area).slice(0, AREA_LIMIT), message: String(message).slice(0, MESSAGE_LIMIT) };
			this.#entries.push(entry);
			if (this.#entries.length > LOG_LIMIT) this.#entries.splice(0, this.#entries.length - LOG_LIMIT);
			this.#schedule();
		} catch {
			// (logging never breaks the app)
		}
	}

	/** The kept entries, oldest first (this page's only, not the desktop app's Rust side) */
	get entries(): readonly LogEntry[] {
		return this.#entries;
	}

	#schedule(): void {
		// (before start: kept in memory, saved once started)
		if (!this.#options || this.#timer !== undefined) return;
		this.#timer = setTimeout(() => void this.flush(), SAVE_AFTER_MS);
	}

	/** Saves the entries now (also done shortly after each new one, and when the app goes to the background) */
	flush(): Promise<void> {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const options = this.#options;
		if (!options) return Promise.resolve();
		const loaded = this.#loaded;
		this.#saving = this.#saving.then(async () => {
			// (never before the stored entries are in: they'd be overwritten)
			await loaded;
			try {
				await set(options.storageKey, { entries: this.#entries.slice() } satisfies StoredLog);
			} catch {
				// (not kept: the log lives in memory only)
			}
		});
		return this.#saving;
	}

	/**
	 * `flush()`, waiting at most `ms`: before something that ends the page (a reload, a restart into
	 * an update). A storage that never answers must not hold that up.
	 */
	flushWithin(ms: number): Promise<void> {
		return Promise.race([this.flush(), new Promise<void>((resolve) => setTimeout(resolve, ms))]);
	}

	/** Forgets all entries (also the kept ones) */
	clear(): Promise<void> {
		this.#entries = [];
		this.#clearedWhileLoading = true;
		void this.#loaded.then(() => (this.#clearedWhileLoading = false));
		return this.flush();
	}

	/** The desktop app's Rust side's lines (none elsewhere), or why they can't be read */
	async #rustEntries(): Promise<LogEntry[] | string> {
		if (!isDesktop()) return [];
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			const entries = await invoke<RustEntry[]>('keel_log');
			return entries.map((e) => ({ time: e.time, level: (e.level.toLowerCase() === 'error' ? 'error' : e.level.toLowerCase() === 'warn' ? 'warn' : 'info') as LogLevel, area: `[pc] ${rustArea(e.target)}`, message: e.message }));
		} catch (e) {
			return e instanceof Error ? e.message : String(e);
		}
	}

	/**
	 * The entries, oldest first, with the desktop app's Rust side's merged in by time; `pc`: why
	 * those can't be read (null: they're in, or there are none)
	 */
	async read(): Promise<{ entries: readonly LogEntry[]; pc: string | null }> {
		const rust = await this.#rustEntries();
		const own = this.#entries;
		if (!Array.isArray(rust)) return { entries: [...own], pc: rust };
		// merged by time (each list is in order already; on a tie this page's line first)
		const merged: LogEntry[] = [];
		let i = 0;
		let j = 0;
		while (i < own.length || j < rust.length) {
			if (j >= rust.length || (i < own.length && own[i]!.time <= rust[j]!.time)) merged.push(own[i++]!);
			else merged.push(rust[j++]!);
		}
		return { entries: merged, pc: null };
	}

	/** The whole log as plain text: a header (app, version, where it runs, time zone), then one line per entry */
	async text(): Promise<string> {
		const options = this.#options;
		const { entries, pc: rust } = await this.read();
		const header = [
			`${options?.appName ?? 'App'} log, copied ${formatTime(Date.now())}`,
			`Version: ${options?.version ?? 'unknown'}`,
			`Running as: ${where()}`,
			`User agent: ${typeof navigator === 'undefined' ? 'unknown' : navigator.userAgent}`,
			`Time zone: ${timeZone()}`,
			...(typeof rust === 'string' ? [`PC log: unavailable (${rust})`] : []),
			`Entries: ${entries.length} (the newest ${LOG_LIMIT} are kept)`,
		];
		return [...header, '', ...entries.map(formatEntry), ''].join('\n');
	}

	/**
	 * Copies `text()` to the clipboard. Call it right in a click handler: Safari (iOS home screen
	 * apps too) allows the clipboard only during the tap, which an `await` before writing would end,
	 * so the text goes in as a promise (`ClipboardItem`). Returns whether it worked; the app shows
	 * its own notice.
	 */
	async copy(): Promise<boolean> {
		const text = this.text();
		try {
			if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
				await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })]);
				return true;
			}
		} catch {
			// (e.g. a browser without promises in ClipboardItem: tried as text below)
		}
		try {
			if (navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(await text);
				return true;
			}
		} catch {
			// (tried the old way below)
		}
		try {
			return copyWithSelection(await text);
		} catch {
			return false;
		}
	}
}

/** The old way: a selected, hidden text area and the copy command (where the Clipboard API is missing or refused) */
function copyWithSelection(text: string): boolean {
	const area = document.createElement('textarea');
	area.value = text;
	area.setAttribute('readonly', '');
	area.style.position = 'fixed';
	area.style.opacity = '0';
	document.body.append(area);
	try {
		area.select();
		return document.execCommand('copy');
	} finally {
		area.remove();
	}
}

/** The app's log */
export const log = new Log();
