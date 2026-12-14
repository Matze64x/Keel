/**
 * Persists the workspace as file-format text, in one of two layouts:
 * - `SingleStorage`: everything under one key (`{ current, beforeImport, revision }`);
 * - `RecordsStorage`: in parts, each record (e.g. a game) under its own key and everything else
 *   under one, so a change writes only its record (with years of records, rewriting everything on
 *   every tap took tens of milliseconds and battery).
 *
 * Where (`StorageBackend`): IndexedDB in a browser and on a phone (all apps on one origin, e.g.
 * github.io, share one database, src/kv: every key here is the app's own, prefixed by it, and
 * nothing is ever deleted outside the app's prefixes); files in the desktop app's data folder.
 */
import { IndexedDbBackend, StaleWorkspaceError, type StorageBackend, type StoreKeys, type StoreOp } from './backend';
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

export { StaleWorkspaceError };

/** Keys must be the app's own: an empty one could match (or, as a prefix, delete) another app's data */
function checkKey(name: string, key: string): string {
	if (typeof key !== 'string' || key.trim() === '') throw new Error(`keel/workspace: ${name} must be the app's own, non-empty key`);
	return key;
}

/** What both layouts share: the bases, the revision check, telling the other tabs */
abstract class Storage {
	protected readonly backend: StorageBackend;
	readonly #basePrefix: string;
	// One channel for sending and receiving: a channel doesn't receive its own messages, so a tab is
	// only told about saves of other tabs (a second channel object in the same tab would hear them).
	readonly #channel: BroadcastChannel | null;
	/** Let go of (`close`): a save still under way when its profile was deleted tells no other tab */
	#closed = false;

	constructor(
		/** The key whose value holds the revision */
		protected readonly key: string,
		basePrefix: string,
		channel: string,
		/** Made with every key and prefix the storage uses: a file store moves them from IndexedDB */
		backend: (keys: StoreKeys) => StorageBackend = () => new IndexedDbBackend(),
		/** The layout's other keys and prefixes */
		more: StoreKeys = { keys: [], prefixes: [] },
	) {
		checkKey('the workspace key', key);
		this.#basePrefix = checkKey('basePrefix', basePrefix);
		checkKey('channel', channel);
		this.#channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(channel);
		this.backend = backend({ keys: [key, ...more.keys], prefixes: [basePrefix, ...more.prefixes] });
	}

	/** Every key and prefix of this storage's own (for deleting all of it: a deleted profile) */
	protected abstract own(): { keys: readonly string[]; prefixes: readonly string[] };

	/**
	 * Deletes everything this storage holds (a deleted profile), if `revision` is still the stored
	 * one (else `StaleWorkspaceError`). Tells other tabs.
	 */
	async destroy(revision: number): Promise<void> {
		const { keys, prefixes } = this.own();
		await this.backend.commit({ key: this.key, revision }, [...prefixes.map((p) => ({ deletePrefix: p })), ...keys.map((k) => ({ delete: k }))]);
		this.#tell();
	}

	/** Whether any device's base is stored (the data was synced before) */
	async hasBases(): Promise<boolean> {
		return ((await this.backend.read([], [this.#basePrefix])).ranges.get(this.#basePrefix) ?? []).length > 0;
	}

	/** Lets go of the BroadcastChannel (a profile no longer shown, or deleted) */
	close(): void {
		this.#closed = true;
		this.#channel?.close();
	}

	/** Tells other tabs about a save (not once closed: a closed channel throws) */
	#tell(): void {
		if (!this.#closed) this.#channel?.postMessage('saved');
	}

	/** Another value through this storage's backend (the profile index, kept next to the first profile's keys) */
	async readValue(key: string): Promise<unknown> {
		return (await this.backend.read([key])).values.get(key);
	}

	/**
	 * Writes another value whose `revision` must still be `revision` (missing: 0), else
	 * `StaleWorkspaceError`. Tells other tabs (and the backend's other writers).
	 */
	async writeValue(key: string, revision: number, value: unknown): Promise<void> {
		await this.backend.commit({ key, revision }, [{ put: key, value }]);
		this.#tell();
	}

	#baseKey(peer: string): string {
		return `${this.#basePrefix}${peer}`;
	}

	async loadBase(peer: string): Promise<StoredBaseText | undefined> {
		const key = this.#baseKey(peer);
		return (await this.backend.read([key])).values.get(key) as StoredBaseText | undefined;
	}

	/** Forgets another device's base (when it's unpaired). */
	async deleteBase(peer: string): Promise<void> {
		const key = this.#baseKey(peer);
		// (the check passes whatever the revision is: deleting a base doesn't depend on the data)
		const stored = (await this.backend.read([this.key])).values.get(this.key) as { revision?: number } | undefined;
		await this.backend.commit({ key: this.key, revision: stored?.revision ?? 0 }, [{ delete: key }]).catch(async (e: unknown) => {
			if (!(e instanceof StaleWorkspaceError)) throw e;
			await this.deleteBase(peer);
		});
	}

	/**
	 * Calls `onChange` when another tab saved the workspace, or another writer of the same store
	 * (the backend's `watch`). Returns a function to stop listening.
	 */
	watch(onChange: () => void): () => void {
		this.#channel?.addEventListener('message', onChange);
		const stopBackend = this.backend.watch?.(onChange);
		return () => {
			this.#channel?.removeEventListener('message', onChange);
			stopBackend?.();
		};
	}

	/**
	 * Saves (`write`'s operations) the workspace and, if given, another device's base (null: delete
	 * it; 'forget all': delete every device's base) in one transaction: either all is saved or
	 * nothing. `revision` is the one this tab loaded or saved last: if another tab saved since,
	 * nothing is saved and it throws `StaleWorkspaceError` (else one tab's save would silently
	 * overwrite the other's). Returns the new revision. Tells other open tabs, so they reload.
	 */
	protected async transact(revision: number, write: (revision: number) => StoreOp[], base?: BaseUpdate): Promise<number> {
		const ops = write(revision + 1);
		if (base === 'forget all') ops.push({ deletePrefix: this.#basePrefix });
		else if (base) ops.push(base.value ? { put: this.#baseKey(base.peer), value: base.value } : { delete: this.#baseKey(base.peer) });
		await this.backend.commit({ key: this.key, revision }, ops);
		this.#tell();
		return revision + 1;
	}
}

/** Everything under one key: `{ current, beforeImport, revision }` */
export class SingleStorage extends Storage {
	readonly #basePrefix: string;

	constructor(key: string, basePrefix: string, channel: string, backend?: (keys: StoreKeys) => StorageBackend) {
		super(key, basePrefix, channel, backend);
		this.#basePrefix = basePrefix;
	}

	protected own() {
		return { keys: [this.key], prefixes: [this.#basePrefix] };
	}

	async load(): Promise<StoredWorkspace | undefined> {
		return (await this.backend.read([this.key])).values.get(this.key) as StoredWorkspace | undefined;
	}

	/** Saves the whole workspace (see `transact`). */
	save(workspace: Omit<StoredWorkspace, 'revision' | 'old'>, revision: number, base?: BaseUpdate): Promise<number> {
		return this.transact(
			revision,
			(next) => [
				{
					put: this.key,
					value: { current: workspace.current, beforeImport: workspace.beforeImport, revision: next, ...(workspace.dataset ? { dataset: workspace.dataset } : {}) } satisfies StoredWorkspace,
				},
			],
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

	constructor(keys: RecordsStorageKeys, basePrefix: string, channel: string, withRecords: (text: string, lines: readonly string[]) => string, backend: (keys: StoreKeys) => StorageBackend = () => new IndexedDbBackend()) {
		checkKey('headTextField', keys.headTextField);
		checkKey('recordPrefix', keys.recordPrefix);
		checkKey('beforeImportKey', keys.beforeImportKey);
		if (keys.legacyKey !== undefined) checkKey('legacyKey', keys.legacyKey);
		super(keys.headKey, basePrefix, channel, backend, {
			keys: [keys.beforeImportKey, ...(keys.legacyKey === undefined ? [] : [keys.legacyKey])],
			prefixes: [checkKey('recordPrefix', keys.recordPrefix)],
		});
		this.#keys = keys;
		this.#withRecords = withRecords;
		this.#basePrefix = basePrefix;
	}

	readonly #basePrefix: string;

	protected own() {
		const k = this.#keys;
		return { keys: [k.headKey, k.beforeImportKey, ...(k.legacyKey === undefined ? [] : [k.legacyKey])], prefixes: [k.recordPrefix, this.#basePrefix] };
	}

	#recordKey(id: string): string {
		return `${this.#keys.recordPrefix}${id}`;
	}

	/** The stored workspace, its parts put together (the records' lines in key order) */
	async load(): Promise<StoredWorkspace | undefined> {
		const k = this.#keys;
		const read = await this.backend.read([k.headKey, k.beforeImportKey], [k.recordPrefix]);
		const head = read.values.get(k.headKey) as Record<string, unknown> | undefined;
		const lines = (read.ranges.get(k.recordPrefix) ?? []) as string[];
		const beforeImport = read.values.get(k.beforeImportKey) as StoredSnapshot | undefined;
		if (!head) {
			if (k.legacyKey === undefined) return undefined;
			// (the old single value: its revision counted under the old key)
			const old = (await this.backend.read([k.legacyKey])).values.get(k.legacyKey) as StoredWorkspace | undefined;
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
			(next) => {
				const ops: StoreOp[] = [{ put: k.headKey, value: { [k.headTextField]: changes.text, fileName: changes.fileName, revision: next, ...(changes.dataset ? { dataset: changes.dataset } : {}) } }];
				// (applied in order: the deletions come before the writes)
				if (changes.replaceAll) {
					ops.push({ deletePrefix: k.recordPrefix });
					if (k.legacyKey !== undefined) ops.push({ delete: k.legacyKey });
				}
				for (const id of changes.deleted) ops.push({ delete: this.#recordKey(id) });
				for (const [id, text] of changes.records) ops.push({ put: this.#recordKey(id), value: text });
				if (changes.beforeImport === null) ops.push({ delete: k.beforeImportKey });
				else if (changes.beforeImport) ops.push({ put: k.beforeImportKey, value: changes.beforeImport });
				return ops;
			},
			base,
		);
	}
}
