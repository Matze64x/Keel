/**
 * The app's data: the working copy plus its sync state, persisted in the browser storage, and in
 * the desktop app in files in its data folder (see `backend.ts`), where Keel's desktop app can sync
 * them while the app is closed.
 *
 * Every change goes through `#commit`, which saves first and only then updates what's shown, so
 * the screen never shows data that isn't stored. A failed save throws and changes nothing.
 *
 * Exchanging data with a file of the app, in the browser and the desktop app alike: importing one
 * adds its records (preview first, can be undone; see the app's `planImport`), exporting hands the
 * data out as a file. The desktop app can also keep a backup file (`backupPath`): written a few
 * seconds after each change and when the window closes, never read back by itself (restoring it is
 * an import). Files are only written if they read back, and always atomically.
 *
 * The app subclasses it with its data format, keys and names (see `WorkspaceOptions`).
 */
import { log } from '../log';
import { requestPersistentStorage, saveFile } from '../desktop/files';
import { fileNameOf, isDesktop, onWindowClose, readFile, writeFile } from '../desktop/tauri';
import { errorMessage } from '../ui/errors';
import { desktopBackend, IndexedDbBackend, UnreadableDataError, type StorageBackend, type StoreKeys } from './backend';
import { readDataset, RecordsStorage, SingleStorage, StaleWorkspaceError, type RecordChanges, type StoredBaseText, type StoredSnapshot } from './storage';
import type { ChangeListener, DataFormat, Dataset, ImportCandidate, RecordsLayout, StoredBase, SyncStore, WorkspaceOptions } from './types';

/** A new data set's id: 128 random bits, hex */
function newDatasetId(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

interface Snapshot<D> {
	readonly working: D;
	/** The file last imported or exported, to suggest its name for the next export */
	readonly fileName: string | null;
}

export { UnreadableDataError };

interface UndoEntry<D> {
	readonly before: D;
	readonly after: D;
	readonly label: string;
}

export class Workspace<D extends object, Plan extends { readonly next: D }, N = number> implements SyncStore<D> {
	readonly isDesktop = isDesktop;

	readonly #format: DataFormat<D, Plan>;
	readonly #options: WorkspaceOptions<D, Plan, N>;
	/** The records layout, if the app uses it */
	readonly #records: RecordsLayout<D> | null;
	readonly #storage: SingleStorage | RecordsStorage;
	readonly #backupDelayMs: number;
	readonly #undoDepth: number;

	// $state.raw: snapshots are replaced as a whole, never mutated, so deep reactivity isn't needed
	// (set in the constructor: the empty data is the app's)
	#current = $state.raw<Snapshot<D>>(undefined as unknown as Snapshot<D>);
	#beforeImport = $state.raw<Snapshot<D> | null>(null);
	ready = $state(false);
	/** The stored data couldn't be read (and isn't from a newer version): clearing it is the way out */
	unreadable = $state(false);
	/** Increases whenever another tab changed the data and it was reloaded */
	revision = $state(0);
	/** Desktop app: why the last backup failed (null: it worked, or there is none) */
	backupError = $state<string | null>(null);
	#dataset = $state.raw<Dataset | null>(null);
	/**
	 * Which data set the data is (null: none yet; sync makes one, named after the device, the first
	 * time it connects: `ensureDataset`). Its name is the user's (`renameDataset`).
	 */
	get dataset(): Dataset | null {
		return this.#dataset;
	}
	/** Desktop app: the backup file (null: none), read from the app's setting (reactive if that is, as the apps' are) */
	get backupPath(): string | null {
		return this.#options.backupPath.get();
	}

	readonly data = $derived(this.#current.working);
	readonly fileName = $derived(this.#current.fileName);
	readonly canUndoImport = $derived(this.#beforeImport !== null);

	/**
	 * Edits that can be undone and redone. Only valid while the data hasn't changed otherwise
	 * (import, another tab, a sync): then the labels are null and undo/redo clear the stacks.
	 */
	#undo = $state.raw<readonly UndoEntry<D>[]>([]);
	#redo = $state.raw<readonly UndoEntry<D>[]>([]);
	readonly undoLabel = $derived(this.#undo.at(-1)?.after === this.#current.working ? this.#undo.at(-1)!.label : null);
	readonly redoLabel = $derived(this.#redo.at(-1)?.before === this.#current.working ? this.#redo.at(-1)!.label : null);

	/** Changes run one at a time, so they can't interleave */
	#queue: Promise<unknown> = Promise.resolve();
	#backupTimer: ReturnType<typeof setTimeout> | undefined;
	/** The app's work held back before it becomes an edit (`holdPending`) */
	#pending = new Set<() => Promise<void> | void>();
	/** The working copy last written to the backup file (in memory: each start writes it once) */
	#backedUp: D | null = null;
	/** The bases loaded so far, by peer; null: none stored */
	#bases = new Map<string, StoredBase<D> | null>();
	#listeners = new Set<ChangeListener>();
	#datasetListeners = new Set<ChangeListener>();
	/** The stored revision this tab loaded or saved last (see `Storage.transact`) */
	#savedRevision = 0;
	/** Records layout: the working copy as stored (a save writes only the records that differ); null: not known */
	#storedWorking: D | null = null;
	/** Records layout: the undo-import snapshot as stored; undefined: not known */
	#storedBeforeImport: Snapshot<D> | null | undefined = undefined;
	/**
	 * The file text of data, serialized once per data object (they're never changed): each save stores
	 * the working copy, base and export as text, and only the working copy is new after an edit.
	 */
	#serialized = new WeakMap<D, string>();

	constructor(options: WorkspaceOptions<D, Plan, N>) {
		this.#options = options;
		this.#format = options.format;
		this.#backupDelayMs = options.backupDelayMs ?? 3000;
		this.#undoDepth = Math.max(1, options.undoDepth ?? 50);
		const storage = options.storage;
		const backend = options.backend ?? (isDesktop ? (keys: StoreKeys): StorageBackend => desktopBackend(keys) : (): StorageBackend => new IndexedDbBackend());
		if (storage.layout === 'single') {
			this.#records = null;
			this.#storage = new SingleStorage(storage.key, options.basePrefix, options.channel, backend);
		} else {
			this.#records = storage;
			this.#storage = new RecordsStorage(storage, options.basePrefix, options.channel, (text, lines) => storage.textWithRecords(text, lines), backend);
		}
		this.#current = { working: options.format.empty, fileName: null };
	}

	// ------------------------------------------------------------------ the data as text

	#serialize(data: D): string {
		let text = this.#serialized.get(data);
		if (text === undefined) this.#serialized.set(data, (text = this.#format.serialize(data)));
		return text;
	}

	/** The file text, after making sure it reads back: a file is never written if it couldn't be opened again. */
	#fileText(data: D): string {
		const text = this.#serialize(data);
		if (!this.#format.parse(text).ok) throw new Error("The file wasn't written: it wouldn't read back correctly. Please report this.");
		return text;
	}

	#parseStored(text: string): D {
		const result = this.#format.parse(text);
		if (result.ok) return result.data;
		const [first] = result.errors;
		throw new UnreadableDataError(`The data stored in this browser can't be read (${first?.path || 'file'}: ${first?.message}).`, this.#format.isNewer(result.errors));
	}

	#toStored({ working, fileName }: Snapshot<D>): StoredSnapshot {
		return { working: this.#serialize(working), fileName };
	}

	#fromStored(stored: StoredSnapshot): Snapshot<D> {
		return { working: this.#parseStored(stored.working), fileName: stored.fileName };
	}

	/**
	 * Formats loaded data once while the browser is idle: saving after the first edit then only
	 * formats what changed (with years of data, the whole text takes a noticeable moment on a phone).
	 */
	#prepareSaving(...data: (D | null | undefined)[]): void {
		const run = () => data.forEach((d) => d && this.#serialize(d));
		// (not before the app has shown the data: an idle moment comes even before that)
		setTimeout(() => (typeof requestIdleCallback === 'function' ? requestIdleCallback(run, { timeout: 2000 }) : run()), 1000);
	}

	// ------------------------------------------------------------------ loading

	/** Loads the stored data. Throws if storage is unavailable or the data is damaged. */
	async load(): Promise<void> {
		let stored;
		try {
			stored = await this.#storage.load();
		} catch (e) {
			// (the desktop app's file store can't be read: Clear starts a new one)
			if (e instanceof UnreadableDataError) this.unreadable = !e.newer;
			throw e;
		}
		this.#savedRevision = stored?.revision ?? 0;
		this.#dataset = readDataset(stored?.dataset);
		this.#storedWorking = null;
		this.#storedBeforeImport = undefined;
		if (stored) {
			try {
				this.#current = this.#fromStored(stored.current);
			} catch (e) {
				this.unreadable = e instanceof UnreadableDataError && !e.newer;
				throw e;
			}
			this.unreadable = false;
			let damaged = false;
			try {
				this.#beforeImport = stored.beforeImport && this.#fromStored(stored.beforeImport);
			} catch {
				// a damaged undo snapshot must not prevent loading the data itself
				this.#beforeImport = null;
				damaged = true;
			}
			// (records layout: data of an older format is written anew in full: its record lines alone would read differently now)
			if (this.#records && !stored.old && this.#records.isCurrentFormat(stored.current.working)) {
				this.#storedWorking = this.#current.working;
				if (!damaged) this.#storedBeforeImport = this.#beforeImport;
			}
			this.#prepareSaving(this.#current.working, this.#beforeImport?.working);
		}
		this.ready = true;
	}

	/** Loads the data and keeps it up to date with other tabs; the desktop app backs it up before closing. Throws only if the data can't be loaded. */
	/**
	 * Reloads when another tab saved, or another writer of the same store (the backend's `watch`);
	 * part of `start`, for a workspace that isn't started (Keel's stand-in). Returns the function
	 * that stops it.
	 */
	watch(): () => void {
		return this.#storage.watch(() => void this.#serial(() => this.#reload()).catch((e: unknown) => log.warn('workspace', `Can’t reload: ${errorMessage(e)}`)));
	}

	async start(): Promise<() => void> {
		void requestPersistentStorage();
		await this.load();
		const stopWatchingTabs = this.watch();
		let stopWatchingClose = () => {};
		if (this.isDesktop) {
			stopWatchingClose = await onWindowClose(() => this.flushBackup());
			// catches up on changes the last run couldn't back up (e.g. it was killed)
			this.#scheduleBackup();
		}
		return () => {
			stopWatchingTabs();
			stopWatchingClose();
			clearTimeout(this.#backupTimer);
		};
	}

	// ------------------------------------------------------------------ import and export

	/** Plans merging a file into the working copy; nothing changes until `applyImport`. */
	planImport(fileName: string, text: string): ImportCandidate<D, Plan> {
		const source = { fileName, from: this.#current.working };
		const result = this.#format.parse(text);
		if (!result.ok) return { ...source, ok: false, errors: result.errors };
		return { ...source, ok: true, plan: this.#format.planImport(source.from, result.data), warnings: result.warnings };
	}

	/** Desktop app: lets the user pick a file and plans importing it. Null if canceled. */
	async chooseImport(): Promise<ImportCandidate<D, Plan> | null> {
		const path = await this.#options.files.chooseExistingFile(`Import a ${this.#options.files.fileTypeName}`);
		return path ? this.planImport(fileNameOf(path), await readFile(path)) : null;
	}

	/** Applies a planned import; it can be undone until the next change. */
	applyImport(candidate: ImportCandidate<D, Plan> & { ok: true }): Promise<void> {
		return this.#serial(async () => {
			if (this.#current.working !== candidate.from) throw new Error('Your data changed in the meantime. Please try again.');
			await this.#commit({ working: candidate.plan.next, fileName: candidate.fileName }, this.#current);
		});
	}

	undoImport(): Promise<void> {
		return this.#serial(async () => {
			if (this.#beforeImport) await this.#commit(this.#beforeImport, null);
		});
	}

	/** Keeps the import: it can no longer be undone (e.g. the user dismissed "Undo import"). */
	keepImport(): Promise<void> {
		return this.#serial(async () => {
			if (this.#beforeImport) await this.#commit(this.#current, null);
		});
	}

	/**
	 * Hands the working copy to the user as a file: in the browser as a download or via the share
	 * sheet (it must start right from the click: browsers block it after an await), in the desktop
	 * app saved where the user chooses. Returns false if canceled.
	 */
	async exportFile(): Promise<boolean> {
		const handedOut = this.#current.working;
		const name = this.#current.fileName ?? this.#options.defaultFileName;
		if (this.isDesktop) {
			const path = await this.#options.files.chooseFileToSave(`Export a ${this.#options.files.fileTypeName}`, name);
			if (!path) return false;
			// (in the queue: no other write, e.g. the backup, can run at the same time)
			await this.#serial(async () => {
				await writeFile(path, this.#fileText(handedOut));
				await this.#rememberFileName(fileNameOf(path));
			});
			return true;
		}
		if (!(await saveFile(this.#fileText(handedOut), name))) return false;
		await this.#serial(() => this.#rememberFileName(name));
		return true;
	}

	/** The name suggested for the next export. Must run inside `#serial`. */
	async #rememberFileName(fileName: string): Promise<void> {
		if (this.#current.fileName !== fileName) await this.#commit({ ...this.#current, fileName }, this.#beforeImport);
	}

	// ------------------------------------------------------------------ desktop: backup file

	/** Sets (or, with null, turns off) the backup file; a new one is written right away. */
	async setBackupPath(path: string | null): Promise<void> {
		this.#options.backupPath.set(path);
		this.#backedUp = null;
		this.backupError = null;
		clearTimeout(this.#backupTimer);
		if (path) await this.backupNow();
	}

	/**
	 * Lets the user choose the backup file (the current one, or one in the Documents folder, is
	 * suggested) and sets it; canceling changes nothing. Throws if the dialog fails.
	 */
	async chooseBackupFile(): Promise<void> {
		const files = this.#options.files;
		const path = await files.chooseFileToSave('Back up to', this.backupPath ?? (await files.suggestedBackupPath()));
		if (path) await this.setBackupPath(path);
	}

	/** Writes the backup file now (if there is one). A failure shows in `backupError`, and is retried on the next change. */
	backupNow(): Promise<void> {
		clearTimeout(this.#backupTimer);
		this.#backupTimer = undefined;
		return this.#serial(async () => {
			const path = this.#options.backupPath.get();
			if (!this.isDesktop || !path) return;
			const data = this.#current.working;
			// (no data, e.g. just cleared: the backup keeps the last data instead, as a way back)
			if (data === this.#backedUp || this.#format.isEmpty(data)) return;
			try {
				await writeFile(path, this.#fileText(data));
				this.#backedUp = data;
				this.backupError = null;
			} catch (e) {
				this.backupError = errorMessage(e);
			}
		});
	}

	/**
	 * Work the app holds back before it becomes an edit (e.g. an editor that saves typing once it
	 * pauses): `settled()`, `flushBackup()` and the desktop window closing run `flush` first, which
	 * makes its edit at once. Returns the function that stops that (e.g. the editor is gone).
	 */
	holdPending(flush: () => Promise<void> | void): () => void {
		this.#pending.add(flush);
		return () => void this.#pending.delete(flush);
	}

	/** Waits until the changes made so far are saved, including those `holdPending` holds back (e.g. before the app reloads) */
	async settled(): Promise<void> {
		// (a failing flush mustn't keep the rest from being saved: the app shows its own failure)
		await Promise.all([...this.#pending].map(async (flush) => flush()).map((p) => p.catch(() => undefined)));
		// (a task can queue another one: wait until nothing new was queued)
		let queue;
		do {
			queue = this.#queue;
			await queue.catch(() => undefined);
		} while (queue !== this.#queue);
	}

	/** Writes a pending backup right away (e.g. the window is closing). */
	async flushBackup(): Promise<void> {
		// a change still being saved (or held back) schedules its backup only when it's done: wait for it
		await this.settled();
		if (this.#backupTimer !== undefined) await this.backupNow();
	}

	#scheduleBackup(): void {
		if (!this.isDesktop || !this.#options.backupPath.get()) return;
		clearTimeout(this.#backupTimer);
		this.#backupTimer = setTimeout(() => void this.backupNow(), this.#backupDelayMs);
	}

	// ------------------------------------------------------------------ editing

	/**
	 * Applies an edit (a pure function of the app's core) to the working copy and saves it.
	 * `label` describes it for undo, e.g. 'Delete “Rent”' (`undoable` false: not offered for undo,
	 * e.g. a change the app makes by itself). Throws (and changes nothing) if the edit is invalid.
	 */
	edit(label: string, change: (data: D, now: N) => D, { undoable = true }: { undoable?: boolean } = {}): Promise<void> {
		return this.#serial(async () => {
			const before = this.#current.working;
			const after = change(before, this.#options.now());
			if (after === before) return;
			await this.#replaceWorking(after);
			if (!undoable) return;
			this.#undo = [...this.#undo.slice(-(this.#undoDepth - 1)), { before, after, label }];
			this.#redo = [];
		});
	}

	/** Undoes the last edit. Returns its label, or null if there's nothing (valid) to undo. */
	undo(): Promise<string | null> {
		return this.#serial(async () => {
			const last = this.#undo.at(-1);
			if (!last) return null;
			// an import changed the data since: undoing would also revert that, so don't
			if (this.#current.working !== last.after) {
				this.#undo = [];
				this.#redo = [];
				return null;
			}
			await this.#replaceWorking(last.before);
			this.#undo = this.#undo.slice(0, -1);
			this.#redo = [...this.#redo, last];
			return last.label;
		});
	}

	/** Redoes the last undone edit. Returns its label, or null if there's nothing (valid) to redo. */
	redo(): Promise<string | null> {
		return this.#serial(async () => {
			const next = this.#redo.at(-1);
			if (!next || this.#current.working !== next.before) {
				this.#redo = [];
				return null;
			}
			await this.#replaceWorking(next.after);
			this.#redo = this.#redo.slice(0, -1);
			this.#undo = [...this.#undo, next];
			return next.label;
		});
	}

	/**
	 * Deletes the data on this device, with no undo (what the format's `cleared` keeps stays, if the
	 * data could be read). Every device's base is forgotten too, so the next sync brings their data
	 * back here instead of deleting it there. Also while syncing (Keel's desktop app may sync for the
	 * app: its switch isn't the app's): a round under way names the old base, and its result is
	 * dropped (`PeerSession`). The backup file keeps the last data.
	 */
	clear(): Promise<void> {
		return this.#serial(async () => {
			const readable = this.ready && !this.unreadable ? this.#current.working : null;
			const next: Snapshot<D> = { working: this.#format.cleared?.(readable) ?? this.#format.empty, fileName: null };
			// (everything goes: what's stored may not even be readable)
			this.#storedWorking = null;
			// (a new start: the next sync joins the other device's data set, or makes a new one)
			this.#savedRevision = await this.#save(next, null, 'forget all', null);
			this.#dataset = null;
			this.#storedWorking = next.working;
			this.#storedBeforeImport = null;
			this.#bases.clear();
			this.#undo = [];
			this.#redo = [];
			const changed = next.working !== this.#current.working;
			this.#current = next;
			this.#beforeImport = null;
			this.unreadable = false;
			if (changed) {
				this.#scheduleBackup();
				this.#emit(null);
			}
		});
	}

	/** Must run inside `#serial`. An edit invalidates "undo import" (it would discard the edit). */
	async #replaceWorking(working: D): Promise<void> {
		await this.#commit({ ...this.#current, working }, null);
	}

	// ------------------------------------------------------------------ syncing with other devices

	/** Calls `listener` after each change of the working copy. Returns a function to stop. */
	onChange(listener: ChangeListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(peer: string | null): void {
		for (const listener of this.#listeners) listener(peer);
	}

	current(): D {
		return this.#current.working;
	}

	/** Saving now would replace stored data that isn't loaded (not yet, or unreadable) */
	#checkLoaded(): void {
		if (!this.ready || this.unreadable) throw new Error('The data isn’t loaded.');
	}

	/** Calls `listener` after the data set changed (renamed here: null; by a sync: its peer). Returns a function to stop. */
	onDatasetChange(listener: ChangeListener): () => void {
		this.#datasetListeners.add(listener);
		return () => this.#datasetListeners.delete(listener);
	}

	/** `SyncStore`: no data worth keeping (the format's `isEmpty`) */
	isEmpty(data: D): boolean {
		return this.#format.isEmpty(data);
	}

	/** `SyncStore`: the data set, made (named `defaultName`, e.g. the device's name) and saved if there's none yet */
	ensureDataset(defaultName: string): Promise<Dataset> {
		return this.#serial(async () => {
			if (this.#dataset) return this.#dataset;
			this.#checkLoaded();
			const dataset: Dataset = { id: newDatasetId(), name: defaultName.trim() || 'Data', renamedAt: 0 };
			await this.#commit(this.#current, this.#beforeImport, undefined, null, dataset);
			return dataset;
		});
	}

	/**
	 * Names the data set (made if there's none yet). The name travels with the next sync (the newer
	 * name wins), so connected devices are told at once. Throws if the name is empty.
	 */
	renameDataset(name: string): Promise<void> {
		const trimmed = name.trim();
		if (trimmed === '') return Promise.reject(new Error('The name can’t be empty.'));
		return this.#serial(async () => {
			if (this.#dataset?.name === trimmed) return;
			this.#checkLoaded();
			const dataset: Dataset = { id: this.#dataset?.id ?? newDatasetId(), name: trimmed, renamedAt: Date.now() };
			await this.#commit(this.#current, this.#beforeImport, undefined, null, dataset);
			// (sync passes it on: a round carries the new name)
			for (const listener of this.#datasetListeners) listener(null);
		});
	}

	/** `SyncStore`: a newer name of this data set chosen elsewhere (Keel's desktop app) */
	adoptDataset(dataset: Dataset): Promise<boolean> {
		return this.#serial(async () => {
			const mine = this.#dataset;
			if (!this.ready || this.unreadable || !mine || mine.id !== dataset.id || dataset.renamedAt <= mine.renamedAt) return false;
			const name = String(dataset.name).trim().slice(0, 64);
			if (name === '') return false;
			await this.#commit(this.#current, this.#beforeImport, undefined, null, { id: mine.id, name, renamedAt: dataset.renamedAt });
			for (const listener of this.#datasetListeners) listener(null);
			return true;
		});
	}

	/** `SyncStore`: a sync's change of the working copy and the peer's base, saved in one transaction. */
	transact<T>(
		peer: string,
		change: (working: D, base: StoredBase<D> | null, dataset: Dataset | null) => { working: D; base: StoredBase<D> | null; value: T; dataset?: Dataset },
	): Promise<T> {
		return this.#serial(async () => {
			const base = await this.#base(peer);
			const before = this.#current.working;
			const result = change(before, base, this.#dataset);
			const workingChanged = result.working !== before;
			const baseChanged = result.base !== base;
			if (workingChanged || baseChanged || result.dataset) {
				const previous = result.base?.previous;
				const stored: StoredBaseText | null = result.base && {
					text: this.#serialize(result.base.data),
					hash: result.base.hash,
					previous: previous ? { text: this.#serialize(previous.data), hash: previous.hash } : null,
				};
				// a sync's change invalidates "undo import" like an edit does
				await this.#commit(
					{ ...this.#current, working: result.working },
					workingChanged ? null : this.#beforeImport,
					baseChanged ? { peer, value: stored } : undefined,
					peer,
					result.dataset ?? this.#dataset,
				);
				this.#bases.set(peer, result.base);
				if (result.dataset) for (const listener of this.#datasetListeners) listener(peer);
			}
			return result.value;
		});
	}

	async #base(peer: string): Promise<StoredBase<D> | null> {
		const cached = this.#bases.get(peer);
		if (cached !== undefined) return cached;
		const stored = await this.#storage.loadBase(peer);
		// a damaged or outdated base only means merging without one (nothing counts as deleted)
		const read = (text: string, hash: string) => {
			const result = this.#format.parse(text);
			return result.ok && this.#options.hash(text) === hash ? { data: result.data, hash } : null;
		};
		let base: StoredBase<D> | null = null;
		if (stored) {
			const current = read(stored.text, stored.hash);
			if (current) base = { ...current, previous: stored.previous ? read(stored.previous.text, stored.previous.hash) : null };
		}
		this.#bases.set(peer, base);
		return base;
	}

	/** Reloads what another tab saved. Must run inside `#serial`. */
	async #reload(): Promise<void> {
		const before = this.#current.working;
		await this.load();
		// (another tab may have synced too)
		this.#bases.clear();
		this.revision++;
		if (this.#current.working !== before) this.#emit(null);
	}

	/** Forgets what was last agreed on with a device (it was unpaired). */
	forgetPeer(peer: string): Promise<void> {
		return this.#serial(async () => {
			await this.#storage.deleteBase(peer);
			this.#bases.delete(peer);
		});
	}

	/**
	 * Runs a task after the ones before it. If another tab saved in between (`StaleWorkspaceError`),
	 * reloads its data and runs the task again on it, so neither tab's change is lost.
	 */
	#serial<T>(task: () => Promise<T>): Promise<T> {
		const attempt = async (): Promise<T> => {
			for (let tries = 1; ; tries++) {
				try {
					return await task();
				} catch (e) {
					if (!(e instanceof StaleWorkspaceError) || tries >= 3) throw e;
					await this.#reload();
				}
			}
		};
		const run = this.#queue.then(attempt, attempt);
		this.#queue = run.catch(() => undefined);
		return run;
	}

	/**
	 * Saves and then shows a new state. `beforeImport` is what "Undo import" restores; any change
	 * other than an import or export (e.g. editing) must pass null, so undo can't discard it.
	 */
	async #commit(
		next: Snapshot<D>,
		beforeImport: Snapshot<D> | null,
		base?: { peer: string; value: StoredBaseText | null },
		cause: string | null = null,
		dataset: Dataset | null = this.#dataset,
	): Promise<void> {
		this.#savedRevision = await this.#save(next, beforeImport, base, dataset);
		this.#dataset = dataset;
		this.#storedWorking = next.working;
		this.#storedBeforeImport = beforeImport;
		const changed = next.working !== this.#current.working;
		this.#current = next;
		this.#beforeImport = beforeImport;
		if (changed) {
			this.#scheduleBackup();
			this.#emit(cause);
		}
	}

	/** Saves a state in the app's layout (with the data set, which every save writes); returns the new revision. */
	#save(next: Snapshot<D>, beforeImport: Snapshot<D> | null, base: { peer: string; value: StoredBaseText | null } | 'forget all' | undefined, dataset: Dataset | null): Promise<number> {
		if (this.#storage instanceof SingleStorage) {
			return this.#storage.save({ current: this.#toStored(next), beforeImport: beforeImport && this.#toStored(beforeImport), ...(dataset ? { dataset } : {}) }, this.#savedRevision, base);
		}
		return this.#storage.save({ ...this.#changes(this.#records!, next, beforeImport), dataset }, this.#savedRevision, base);
	}

	/** Records layout: what a save of `next` has to write: the records that differ from the stored ones, and the rest */
	#changes(layout: RecordsLayout<D>, next: Snapshot<D>, beforeImport: Snapshot<D> | null): RecordChanges {
		const stored = this.#storedWorking;
		const left = new Map((stored ? layout.records(stored) : []).map((r) => [r.id, r]));
		const records = new Map<string, string>();
		for (const r of layout.records(next.working)) {
			if (left.get(r.id) !== r) records.set(r.id, layout.recordText(r));
			left.delete(r.id);
		}
		return {
			text: layout.textWithoutRecords(next.working),
			fileName: next.fileName,
			records,
			deleted: [...left.keys()],
			replaceAll: stored === null,
			beforeImport: beforeImport === this.#storedBeforeImport ? undefined : beforeImport && this.#toStored(beforeImport),
		};
	}
}
