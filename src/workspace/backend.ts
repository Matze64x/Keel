/**
 * Where keel/workspace keeps its keys and values: IndexedDB (Keel's shared store, src/kv) in a
 * browser and on a phone; in the desktop app, files in its data folder (the crate's
 * `desktop::store`), so Keel's desktop app can sync the data while the app is closed. Both hold the
 * same keys and values (the app's literal keys, see `WorkspaceStorage`).
 *
 * Upgrade path (2026-12): a desktop app's first start with the file store copies the app's keys
 * from IndexedDB into it, in one commit; IndexedDB is left as it was, with a marker
 * (`<first key>:moved-to-files`) so it's never copied again (if the files went missing, old data
 * and old bases would come back).
 */
import { log } from '../log';
import { createStore, get, promisifyRequest, type UseStore } from '../kv';
import { errorMessage } from '../ui/errors';
import { keelLink } from '../desktop/keel-link';

/** A change in a commit; a commit applies them in order */
export type StoreOp = { readonly put: string; readonly value: unknown } | { readonly delete: string } | { readonly deletePrefix: string };

/** A commit applies only if the value at `key` has this `revision` (missing: 0) */
export interface StoreCheck {
	readonly key: string;
	readonly revision: number;
}

export interface StoreRead {
	/** The keys asked for that have a value */
	readonly values: ReadonlyMap<string, unknown>;
	/** For each prefix asked for, its values in key order */
	readonly ranges: ReadonlyMap<string, readonly unknown[]>;
}

/** The keys a storage uses (moved from IndexedDB into the file store at the first start) */
export interface StoreKeys {
	readonly keys: readonly string[];
	readonly prefixes: readonly string[];
}

export interface StorageBackend {
	read(keys: readonly string[], prefixes?: readonly string[]): Promise<StoreRead>;
	/** Applies `ops` atomically if `check` holds; else throws `StaleWorkspaceError` */
	commit(check: StoreCheck, ops: readonly StoreOp[]): Promise<void>;
	/**
	 * Calls `onChange` when another writer committed to the same store (not for this backend's own
	 * commits), e.g. Keel's desktop app syncing the data while the app's window is its client.
	 * Returns a function to stop. Optional: other tabs on IndexedDB are told through the
	 * BroadcastChannel instead.
	 */
	watch?(onChange: () => void): () => void;
}

/** The stored data can't be read: damaged, or from a version the app no longer reads (or not yet) */
export class UnreadableDataError extends Error {
	constructor(
		message: string,
		/** Written by a newer version: updating the app helps, clearing would lose it */
		readonly newer: boolean,
	) {
		super(message);
	}
}

/** Another tab saved the workspace since this one loaded it: reload and try again. */
export class StaleWorkspaceError extends Error {
	constructor() {
		super('Another tab changed the data at the same time. Please try again.');
	}
}

/** All keys starting with `prefix` (and nothing else) */
export const prefixRange = (prefix: string) => IDBKeyRange.bound(prefix, `${prefix}￿`);

/** IndexedDB: the shared database and store (keel's kv), a connection of its own per storage */
export class IndexedDbBackend implements StorageBackend {
	readonly #store: UseStore = createStore();

	async read(keys: readonly string[], prefixes: readonly string[] = []): Promise<StoreRead> {
		return this.#store('readonly', async (s) => {
			const [values, ranges] = await Promise.all([
				Promise.all(keys.map((key) => promisifyRequest(s.get(key)))),
				Promise.all(prefixes.map((prefix) => promisifyRequest(s.getAll(prefixRange(prefix))))),
			]);
			return {
				values: new Map(keys.flatMap((key, i) => (values[i] === undefined ? [] : [[key, values[i]] as const]))),
				ranges: new Map(prefixes.map((prefix, i) => [prefix, ranges[i]!])),
			};
		});
	}

	async commit(check: StoreCheck, ops: readonly StoreOp[]): Promise<void> {
		/** Why the transaction was aborted here (else the browser reports only "aborted") */
		let failure: unknown = null;
		await this.#store('readwrite', (s) => {
			const request = s.get(check.key);
			request.onsuccess = () => {
				try {
					if (((request.result as { revision?: number } | undefined)?.revision ?? 0) !== check.revision) throw new StaleWorkspaceError();
					// (requests in a transaction run in order)
					for (const op of ops) {
						if ('put' in op) s.put(op.value, op.put);
						else if ('delete' in op) s.delete(op.delete);
						else s.delete(prefixRange(op.deletePrefix));
					}
				} catch (e) {
					failure = e;
					s.transaction.abort();
				}
			};
			return promisifyRequest(s.transaction).catch((e: unknown) => {
				throw failure ?? e;
			});
		});
	}

	/** One value (outside a transaction) */
	get<T>(key: string): Promise<T | undefined> {
		return get<T>(key, this.#store);
	}

	/** The keys and values under a prefix, in key order */
	entries(prefix: string): Promise<[string, unknown][]> {
		return this.#store('readonly', (s) => {
			const found: [string, unknown][] = [];
			const request = s.openCursor(prefixRange(prefix));
			return new Promise<[string, unknown][]>((resolve, reject) => {
				request.onsuccess = () => {
					const cursor = request.result;
					if (!cursor) return resolve(found);
					found.push([cursor.key as string, cursor.value]);
					cursor.continue();
				};
				request.onerror = () => reject(request.error);
			});
		});
	}
}

/** How the file store's commands are invoked (the desktop app's own; Keel's desktop app passes one for another app's folder) */
export type StoreInvoke = <T>(command: 'workspace_open' | 'workspace_read' | 'workspace_commit', args?: Record<string, unknown>) => Promise<T>;

// (the crate's desktop::store errors)
const STALE = 'keel:stale';
const DAMAGED = 'keel:damaged ';
const NEWER = 'keel:newer ';

/** A store error as keel/workspace's: unreadable data (Clear helps), or a newer version's */
function storeError(e: unknown): unknown {
	const message = errorMessage(e);
	if (message === STALE) return new StaleWorkspaceError();
	if (message.startsWith(DAMAGED)) return new UnreadableDataError(`The stored data can't be read: ${message.slice(DAMAGED.length)}`, false);
	if (message.startsWith(NEWER)) return new UnreadableDataError(message.slice(NEWER.length), true);
	return e;
}

/** The value's revision (keel/workspace's head and single value have one), kept by the store for the check */
const revisionOf = (value: unknown): number | undefined => {
	const revision = (value as { revision?: unknown } | null)?.revision;
	return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? revision : undefined;
};

async function tauriInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<T>(command, args);
}

/** A desktop app without the file store's commands (only the apps' faked Tauri in their e2e tests) */
const isUnknownCommand = (e: unknown) => /unknown command|command \S+ not found/i.test(errorMessage(e));

/**
 * The file store. Values travel as JSON text. Opened on first use: a new store gets what IndexedDB
 * holds under `keys` first (unless `migrate` is false, e.g. for another app's folder). Without the
 * store's commands, IndexedDB is used (`fallback`).
 */
export class FileBackend implements StorageBackend {
	readonly #invoke: StoreInvoke;
	readonly #keys: StoreKeys;
	readonly #fallback: IndexedDbBackend | null;
	#opened: Promise<StorageBackend> | null = null;
	/** Another writer of the same files committed (`StorageBackend.watch`): e.g. Keel's desktop app and the app's window */
	readonly watch?: (onChange: () => void) => () => void;

	constructor(keys: StoreKeys, options: { invoke?: StoreInvoke; fallback?: IndexedDbBackend | null; watch?: (onChange: () => void) => () => void } = {}) {
		this.#keys = keys;
		this.#invoke = options.invoke ?? tauriInvoke;
		this.#fallback = options.fallback === undefined ? new IndexedDbBackend() : options.fallback;
		if (options.watch) this.watch = options.watch;
	}

	#open(): Promise<StorageBackend> {
		return (this.#opened ??= this.#opening().catch((e: unknown) => {
			this.#opened = null;
			throw e;
		}));
	}

	async #opening(): Promise<StorageBackend> {
		let fresh: boolean;
		try {
			({ fresh } = await this.#invoke<{ fresh: boolean }>('workspace_open'));
		} catch (e) {
			if (this.#fallback && isUnknownCommand(e)) {
				log.warn('workspace', `No file store (${errorMessage(e)}): the data stays in the browser storage`);
				return this.#fallback;
			}
			throw storeError(e);
		}
		if (fresh) await this.#migrate();
		return { read: (keys, prefixes) => this.#read(keys, prefixes), commit: (check, ops) => this.#commit(check, ops) };
	}

	/** Copies the app's keys from IndexedDB into the new store (one commit: all or nothing) */
	async #migrate(): Promise<void> {
		const { keys, prefixes } = this.#keys;
		const marker = `${keys[0]}:moved-to-files`;
		const ops: StoreOp[] = [];
		if (this.#fallback && (await this.#fallback.get(marker)) !== undefined) {
			// (moved before: the files went missing since; the browser storage has older data)
			log.warn('workspace', 'The data files are missing: starting with no data (the browser storage has only older data)');
		} else if (this.#fallback) {
			const old = await this.#fallback.read(keys);
			for (const [key, value] of old.values) ops.push({ put: key, value });
			for (const prefix of prefixes) for (const [key, value] of await this.#fallback.entries(prefix)) ops.push({ put: key, value });
		}
		await this.#commit({ key: keys[0] ?? '', revision: 0 }, ops);
		if (this.#fallback) await this.#fallback.commit({ key: marker, revision: 0 }, [{ put: marker, value: Date.now() }]).catch(() => undefined);
		log.info('workspace', ops.length ? `The data moved from the browser storage into files (${ops.length} values)` : 'The data is kept in files from now on');
	}

	async #read(keys: readonly string[], prefixes: readonly string[] = []): Promise<StoreRead> {
		const read = await this.#invoke<{ values: Record<string, string>; ranges: Record<string, [string, string][]> }>('workspace_read', { keys, prefixes }).catch((e: unknown) => {
			throw storeError(e);
		});
		return {
			values: new Map(Object.entries(read.values).map(([key, text]) => [key, JSON.parse(text) as unknown])),
			// (in IndexedDB's key order: UTF-16 code units, not the file store's UTF-8 bytes)
			ranges: new Map(prefixes.map((prefix) => [prefix, (read.ranges[prefix] ?? []).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, text]) => JSON.parse(text) as unknown)])),
		};
	}

	async #commit(check: StoreCheck, ops: readonly StoreOp[]): Promise<void> {
		const sent = ops.map((op) => {
			if (!('put' in op)) return op;
			const revision = revisionOf(op.value);
			return { put: op.put, value: JSON.stringify(op.value), ...(revision === undefined ? {} : { revision }) };
		});
		await this.#invoke('workspace_commit', { check, ops: sent }).catch((e: unknown) => {
			throw storeError(e);
		});
	}

	async read(keys: readonly string[], prefixes?: readonly string[]): Promise<StoreRead> {
		return (await this.#open()).read(keys, prefixes);
	}

	async commit(check: StoreCheck, ops: readonly StoreOp[]): Promise<void> {
		return (await this.#open()).commit(check, ops);
	}
}

/**
 * The desktop app's store: its own files, or, while its window is Keel's client (Keel syncs for the
 * app: "Let Keel sync"), the same files through Keel, which holds them and syncs them; Keel's
 * commits reload the window (`workspace-changed`). Keel not answering: `KeelUnavailableError`.
 */
export function desktopBackend(keys: StoreKeys): StorageBackend {
	const invoke: StoreInvoke = async <T>(command: Parameters<StoreInvoke>[0], args?: Record<string, unknown>): Promise<T> =>
		(await keelLink.mode()) === 'client' ? keelLink.call<T>(command, args) : tauriInvoke<T>(command, args);
	return new FileBackend(keys, { invoke, watch: (onChange) => keelLink.transport.on('workspace-changed', () => onChange()) });
}
