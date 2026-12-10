/**
 * Persists the workspace in the browser (IndexedDB), as file-format text, in one of two layouts:
 * - `SingleStorage`: everything under one key (`{ current, beforeImport, revision }`);
 * - `RecordsStorage`: in parts, each record (e.g. a game) under its own key and everything else
 *   under one, so a change writes only its record (with years of records, rewriting everything on
 *   every tap took tens of milliseconds and battery).
 *
 * All apps on one origin (e.g. github.io) share one IndexedDB database (src/kv, the one idb-keyval used before): every key here is
 * the app's own (prefixed by it), and nothing is ever deleted outside the app's prefixes.
 */
import { createStore, del, get, promisifyRequest, type UseStore } from '../kv';
import type { Dataset } from './data';

/** A snapshot as file text (assembled from its parts when loaded) */
export interface StoredSnapshot {
	readonly working: string;
	readonly fileName: string | null;
}

export interface StoredWorkspace {
	readonly current: StoredSnapshot;
	/** The state before the last import, to undo it */
	readonly beforeImport: StoredSnapshot | null;
	/** Counts the saves, so a tab can tell that another one saved since it loaded (missing: 0) */
	readonly revision?: number;
	/** Records layout: read from the legacy single value; the first save writes everything */
	readonly old?: true;
	/** Which data set this is (missing: none yet; stored only once there is one, 2026-12) */
	readonly dataset?: Dataset;
}

/** A stored data set as it was saved, or null if there's none (or it's damaged: a new one is made) */
export function readDataset(value: unknown): Dataset | null {
	if (!value || typeof value !== 'object') return null;
	const { id, name, renamedAt } = value as Record<string, unknown>;
	if (typeof id !== 'string' || id === '' || typeof name !== 'string' || typeof renamedAt !== 'number') return null;
	return { id, name, renamedAt };
}

/** The data last agreed on with another device (see the app's `core/peer-sync.ts`), as file-format text */
export interface StoredBaseText {
	readonly text: string;
	readonly hash: string;
	/** The merger's base before this one, until the other device confirms this one */
	readonly previous?: { readonly text: string; readonly hash: string } | null;
}

/** Another device's base to save with the workspace (value null: delete it), or 'forget all': delete every device's base */
export type BaseUpdate = { readonly peer: string; readonly value: StoredBaseText | null } | 'forget all';

/** Another tab saved the workspace since this one loaded it: reload and try again. */
export class StaleWorkspaceError extends Error {
	constructor() {
		super('Another tab changed the data at the same time. Please try again.');
	}
}

/** All keys starting with `prefix` (and nothing else) */
const prefixRange = (prefix: string) => IDBKeyRange.bound(prefix, `${prefix}￿`);

/** Keys must be the app's own: an empty one could match (or, as a prefix, delete) another app's data */
function checkKey(name: string, key: string): string {
	if (typeof key !== 'string' || key.trim() === '') throw new Error(`keel/workspace: ${name} must be the app's own, non-empty key`);
	return key;
}

/** What both layouts share: the bases, the revision check, telling the other tabs */
abstract class Storage {
	// the shared database and store (keel's kv), a connection of its own, to write several keys in one transaction
	protected readonly store: UseStore = createStore();
	readonly #basePrefix: string;
	// One channel for sending and receiving: a channel doesn't receive its own messages, so a tab is
	// only told about saves of other tabs (a second channel object in the same tab would hear them).
	readonly #channel: BroadcastChannel | null;

	constructor(
		/** The key whose value holds the revision */
		protected readonly key: string,
		basePrefix: string,
		channel: string,
	) {
		checkKey('the workspace key', key);
		this.#basePrefix = checkKey('basePrefix', basePrefix);
		checkKey('channel', channel);
		this.#channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(channel);
	}

	#baseKey(peer: string): string {
		return `${this.#basePrefix}${peer}`;
	}

	async loadBase(peer: string): Promise<StoredBaseText | undefined> {
		return get<StoredBaseText>(this.#baseKey(peer), this.store);
	}

	/** Forgets another device's base (when it's unpaired). */
	async deleteBase(peer: string): Promise<void> {
		await del(this.#baseKey(peer), this.store);
	}

	/** Calls `onChange` when another tab saved the workspace. Returns a function to stop listening. */
	watch(onChange: () => void): () => void {
		this.#channel?.addEventListener('message', onChange);
		return () => this.#channel?.removeEventListener('message', onChange);
	}

	/**
	 * Saves (`write`) the workspace and, if given, another device's base (null: delete it; 'forget
	 * all': delete every device's base) in one transaction: either all is saved or nothing.
	 * `revision` is the one this tab loaded or saved last: if another tab saved since, nothing is
	 * saved and it throws `StaleWorkspaceError` (else one tab's save would silently overwrite the
	 * other's). Returns the new revision. Tells other open tabs, so they reload.
	 */
	protected async transact(revision: number, write: (s: IDBObjectStore, revision: number) => void, base?: BaseUpdate): Promise<number> {
		/** Why the transaction was aborted here (else the browser reports only "aborted") */
		let failure: unknown = null;
		await this.store('readwrite', (s) => {
			const request = s.get(this.key);
			request.onsuccess = () => {
				try {
					if (((request.result as { revision?: number } | undefined)?.revision ?? 0) !== revision) throw new StaleWorkspaceError();
					write(s, revision + 1);
					if (base === 'forget all') {
						s.delete(prefixRange(this.#basePrefix));
					} else if (base) {
						if (base.value) s.put(base.value, this.#baseKey(base.peer));
						else s.delete(this.#baseKey(base.peer));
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
		this.#channel?.postMessage('saved');
		return revision + 1;
	}
}

/** Everything under one key: `{ current, beforeImport, revision }` */
export class SingleStorage extends Storage {
	async load(): Promise<StoredWorkspace | undefined> {
		return get<StoredWorkspace>(this.key, this.store);
	}

	/** Saves the whole workspace (see `transact`). */
	save(workspace: Omit<StoredWorkspace, 'revision' | 'old'>, revision: number, base?: BaseUpdate): Promise<number> {
		return this.transact(
			revision,
			(s, next) =>
				s.put(
					{ current: workspace.current, beforeImport: workspace.beforeImport, revision: next, ...(workspace.dataset ? { dataset: workspace.dataset } : {}) } satisfies StoredWorkspace,
					this.key,
				),
			base,
		);
	}
}

export interface RecordsStorageKeys {
	/** The key of everything but the records, the file name and the revision (the head) */
	readonly headKey: string;
	/** The head's property holding the file text without the records, e.g. 'withoutGames' */
	readonly headTextField: string;
	/** The prefix of each record's key (followed by its id) */
	readonly recordPrefix: string;
	/** The key of the snapshot before the last import (whole file text; written only when it changed) */
	readonly beforeImportKey: string;
	/** An older single value (`{ current, beforeImport, revision }`): read when there's no head, deleted by the first full save */
	readonly legacyKey?: string;
}

/** What a save writes: the parts that changed since the last save */
export interface RecordChanges {
	/** The file text without the records */
	readonly text: string;
	readonly fileName: string | null;
	/** Records to write (id → line) */
	readonly records: ReadonlyMap<string, string>;
	/** Records to delete */
	readonly deleted: readonly string[];
	/** Delete every stored record first (what's stored isn't known, e.g. it couldn't be read) */
	readonly replaceAll?: boolean;
	/** Which data set this is (stored in the head; none: not stored) */
	readonly dataset?: Dataset | null;
	/** The snapshot before the last import: new text, null to delete it, undefined to keep it */
	readonly beforeImport?: StoredSnapshot | null;
}

/** Each record under its own key, the rest under the head key */
export class RecordsStorage extends Storage {
	readonly #keys: RecordsStorageKeys;
	readonly #withRecords: (text: string, lines: readonly string[]) => string;

	constructor(keys: RecordsStorageKeys, basePrefix: string, channel: string, withRecords: (text: string, lines: readonly string[]) => string) {
		super(keys.headKey, basePrefix, channel);
		checkKey('headTextField', keys.headTextField);
		checkKey('recordPrefix', keys.recordPrefix);
		checkKey('beforeImportKey', keys.beforeImportKey);
		if (keys.legacyKey !== undefined) checkKey('legacyKey', keys.legacyKey);
		this.#keys = keys;
		this.#withRecords = withRecords;
	}

	#recordKey(id: string): string {
		return `${this.#keys.recordPrefix}${id}`;
	}

	/** The stored workspace, its parts put together (the records' lines in key order) */
	async load(): Promise<StoredWorkspace | undefined> {
		const k = this.#keys;
		const [head, lines, beforeImport] = await this.store('readonly', (s) =>
			Promise.all([
				promisifyRequest(s.get(k.headKey)) as Promise<Record<string, unknown> | undefined>,
				promisifyRequest(s.getAll(prefixRange(k.recordPrefix))) as Promise<string[]>,
				promisifyRequest(s.get(k.beforeImportKey)) as Promise<StoredSnapshot | undefined>,
			]),
		);
		if (!head) {
			if (k.legacyKey === undefined) return undefined;
			// (the old single value: its revision counted under the old key)
			const old = await get<StoredWorkspace>(k.legacyKey, this.store);
			return old && { ...old, revision: 0, old: true };
		}
		const text = head[k.headTextField];
		// (a wrong `headTextField` in the app's options: not "unreadable data", which would offer to clear it)
		if (typeof text !== 'string') throw new Error(`The stored workspace has no "${k.headTextField}": check the app's storage options.`);
		const dataset = readDataset(head['dataset']);
		return {
			current: { working: this.#withRecords(text, lines), fileName: head['fileName'] as string | null },
			beforeImport: beforeImport ?? null,
			revision: head['revision'] as number,
			...(dataset ? { dataset } : {}),
		};
	}

	/** Saves the changed parts (see `transact`). */
	save(changes: RecordChanges, revision: number, base?: BaseUpdate): Promise<number> {
		const k = this.#keys;
		return this.transact(
			revision,
			(s, next) => {
				s.put({ [k.headTextField]: changes.text, fileName: changes.fileName, revision: next, ...(changes.dataset ? { dataset: changes.dataset } : {}) }, k.headKey);
				// (requests in a transaction run in order: the deletions come before the writes)
				if (changes.replaceAll) {
					s.delete(prefixRange(k.recordPrefix));
					if (k.legacyKey !== undefined) s.delete(k.legacyKey);
				}
				for (const id of changes.deleted) s.delete(this.#recordKey(id));
				for (const [id, text] of changes.records) s.put(text, this.#recordKey(id));
				if (changes.beforeImport === null) s.delete(k.beforeImportKey);
				else if (changes.beforeImport) s.put(changes.beforeImport, k.beforeImportKey);
			},
			base,
		);
	}
}
