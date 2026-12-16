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
import { backupFileProfile, indexKey, MAX_DELETED, newProfileId, profileBackupPath, profileKey, profilePrefix, profileStorage, readIndex, takeProfileBlock, withProfileBlock, type DeletedProfile, type Profile, type ProfileId, type ProfileIndex } from './profiles';
import { readDataset, RecordsStorage, SingleStorage, StaleWorkspaceError, type RecordChanges, type StoredBaseText, type StoredSnapshot } from './storage';
import type { ChangeListener, DataFormat, Dataset, ImportCandidate, ImportProfile, RecordsLayout, StoredBase, SyncStore, WorkspaceOptions, WorkspaceStorage } from './types';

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
	#storage: SingleStorage | RecordsStorage;
	readonly #makeBackend: (keys: StoreKeys) => StorageBackend;
	/** One profile's workspace inside the app's (internal option `profile`): no index, no other profiles */
	readonly #inner: boolean;
	/** The profile shown (its keys are `#storage`'s) */
	#pid: ProfileId;
	/** The first profile's storage (the app's own keys), through which the index is read and written */
	#first: SingleStorage | RecordsStorage | null = null;
	/** The profiles (null: only the first, never another one made) */
	#index = $state.raw<ProfileIndex | null>(null);
	/** The profiles' own workspaces, for sync (`profileStore`) */
	readonly #others = new Map<ProfileId, Promise<Workspace<D, Plan, N>>>();
	readonly #profilesListeners = new Set<() => void>();
	/** Watching the storage (`watch`): renewed when another profile is shown */
	#watching = false;
	#stopStorageWatch: (() => void) | null = null;
	#stopIndexWatch: (() => void) | null = null;
	#stopWatch: (() => void) | null = null;
	/** Loaded at least once (the first loading shows the index's current profile) */
	#everLoaded = false;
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
	 * No profile (a new install, or every profile was deleted): nothing can be edited until one is
	 * made (`createProfile`) or a synced device brings its profiles; the app asks for one
	 */
	#none = $state(false);
	/** There's a profile to keep data in (see `createProfile`); false: the app asks the user to make one */
	get hasProfile(): boolean {
		return !this.#none;
	}
	/**
	 * Which data set the data is (null: none yet; sync makes one, named after the device, the first
	 * time it connects: `ensureDataset`). Its name is the user's (`renameDataset`).
	 */
	get dataset(): Dataset | null {
		// (with no profile, what an older version left there isn't one)
		return this.#none ? null : this.#dataset;
	}
	/** Desktop app: the backup file (null: none), read from the app's setting (reactive if that is, as the apps' are) */
	get backupPath(): string | null {
		const path = this.#options.backupPath.get();
		return path && profileBackupPath(path, this.#dataset?.id ?? null);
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
	/** Where `#backedUp` was written (a profile's file follows its data set id: written anew when that changes) */
	#backedUpPath: string | null = null;
	/** The data set `#backedUp` was written with (its name is in the file: written anew when renamed) */
	#backedUpDataset: Dataset | null = null;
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
		this.#makeBackend = options.backend ?? (isDesktop ? (keys: StoreKeys): StorageBackend => desktopBackend(keys) : (): StorageBackend => new IndexedDbBackend());
		this.#inner = options.profile !== undefined;
		this.#pid = options.profile ?? '';
		this.#records = options.storage.layout === 'single' ? null : options.storage;
		this.#storage = this.#makeStorage(this.#pid);
		this.#current = { working: options.format.empty, fileName: null };
	}

	/** A profile's storage (its keys, bases and BroadcastChannel) */
	#makeStorage(pid: ProfileId): SingleStorage | RecordsStorage {
		const options = this.#options;
		const storage: WorkspaceStorage<D> = profileStorage(options.storage, pid);
		const basePrefix = profilePrefix(options.basePrefix, pid);
		const channel = profileKey(options.channel, pid);
		if (storage.layout === 'single') return new SingleStorage(storage.key, basePrefix, channel, this.#makeBackend);
		return new RecordsStorage(storage, basePrefix, channel, (text, lines) => storage.textWithRecords(text, lines), this.#makeBackend);
	}

	/** The first profile's storage: the index is kept next to its keys (on a desktop, the first to open the file store moves the browser's data there) */
	#firstStorage(): SingleStorage | RecordsStorage {
		if (this.#pid === '' && !this.#inner) return this.#storage;
		return (this.#first ??= this.#makeStorage(''));
	}

	// ------------------------------------------------------------------ the data as text

	#serialize(data: D): string {
		let text = this.#serialized.get(data);
		if (text === undefined) this.#serialized.set(data, (text = this.#format.serialize(data)));
		return text;
	}

	/**
	 * The file text, after making sure it reads back: a file is never written if it couldn't be opened
	 * again. It carries the profile it belongs to (`withProfileBlock`), so it's self-contained.
	 */
	#fileText(data: D): string {
		const text = this.#serialize(data);
		if (!this.#format.parse(text).ok) throw new Error("The file wasn't written: it wouldn't read back correctly. Please report this.");
		const dataset = this.dataset;
		return dataset ? withProfileBlock(text, dataset) : text;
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
			for (let tries = 1; ; tries++) {
				if (!this.#inner) {
					await this.#loadIndex(!this.#everLoaded);
					// (the shown one was deleted elsewhere, e.g. by Keel's sync: the index's current one is shown)
					const listed = this.#index?.profiles ?? [];
					if (this.#index && !listed.some((p) => p.pid === this.#pid) && (listed.length > 0 || this.#pid !== '')) {
						this.#show(listed.some((p) => p.pid === this.#index!.current) ? this.#index.current : (listed[0]?.pid ?? ''));
					}
				}
				stored = await this.#storage.load();
				// (the shown one's data was there and is gone: deleted elsewhere, and the index read just before
				// didn't say so yet: read again, so its data isn't saved anew in a deleted profile's keys)
				if (this.#inner || stored || this.#loadedPid !== this.#pid || this.#savedRevision === 0 || tries >= 2) break;
			}
			// (a profile's own workspace whose data was there and is gone: its profile was deleted, e.g. by the app's
			// window while Keel syncs, before this side read the index: it saves nothing more, so a sync can't bring it back)
			if (this.#inner && !stored && this.#savedRevision > 0) {
				this.#deleted = true;
				throw new Error('That profile was deleted.');
			}
		} catch (e) {
			// (the desktop app's file store can't be read: Clear starts a new one)
			if (e instanceof UnreadableDataError) this.unreadable = !e.newer;
			throw e;
		}
		// (read before anything changes: what's shown changes at once, with no wait in between)
		const listed = this.#inner || (this.#index?.profiles.some((p) => p.pid === this.#pid) ?? false);
		const synced = !listed && this.#pid === '' && (await this.#storage.hasBases());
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
		} else {
			// (nothing stored, e.g. the last profile was just deleted: nothing shown)
			this.#current = { working: this.#format.empty, fileName: null };
			this.#beforeImport = null;
			this.unreadable = false;
		}
		if (!this.#inner) this.#none = !this.#counts(listed, synced);
		this.ready = true;
		this.#everLoaded = true;
		this.#loadedPid = this.#pid;
		this.#profilesChanged();
	}

	/**
	 * Whether the loaded data is a profile: one the index lists, or the first profile's data if it
	 * has anything worth keeping (data, a name, a device it synced with). Before profiles, an app
	 * always had data: a new install's empty, unnamed data is no profile (also from an older version,
	 * which gave it a data set when it tried to sync).
	 */
	#counts(listed: boolean, synced: boolean): boolean {
		if (listed) return true;
		if (this.#pid !== '') return false;
		// (a deleted one's data left behind, e.g. its keys couldn't be removed: not brought back)
		if (this.#dataset && this.#index?.deleted.some((d) => d.id === this.#dataset!.id)) return false;
		return synced || !this.#format.isEmpty(this.#current.working) || (this.#dataset?.renamedAt ?? 0) > 0;
	}

	/** The profile whose data is loaded (another one may be being shown) */
	#loadedPid: ProfileId | null = null;

	/** Loads the data and keeps it up to date with other tabs; the desktop app backs it up before closing. Throws only if the data can't be loaded. */
	/**
	 * Reloads when another tab saved, or another writer of the same store (the backend's `watch`);
	 * part of `start`, for a workspace that isn't started (Keel's stand-in). Returns the function
	 * that stops it.
	 */
	watch(): () => void {
		this.#watching = true;
		this.#watchStorage();
		this.#stopWatch = () => {
			this.#watching = false;
			this.#stopStorageWatch?.();
			this.#stopStorageWatch = null;
			this.#stopIndexWatch?.();
			this.#stopIndexWatch = null;
		};
		return this.#stopWatch;
	}

	/** Watches the shown profile's storage, and the index (another tab, or Keel, made or deleted a profile) */
	#watchStorage(): void {
		this.#stopStorageWatch?.();
		this.#stopIndexWatch?.();
		this.#stopStorageWatch = this.#storage.watch(() => void this.#serial(() => this.#reload()).catch((e: unknown) => this.#deleted || log.warn('workspace', `Can’t reload: ${errorMessage(e)}`)));
		// (the first profile's storage hears the index's saves; shown, its reload reads the index anyway)
		this.#stopIndexWatch =
			this.#inner || this.#storage === this.#firstStorage()
				? null
				: this.#firstStorage().watch(() => void this.#loadIndex(false).then(() => this.#profilesChanged()).catch(() => undefined));
	}

	async start(): Promise<() => void> {
		void requestPersistentStorage();
		await this.load();
		const stopWatchingTabs = this.watch();
		let stopWatchingClose = () => {};
		if (this.isDesktop) {
			stopWatchingClose = await onWindowClose(() => this.flushBackup());
			// catches up on changes the last run couldn't back up (e.g. it was killed); a backup path Keel's
			// desktop app set while the app was closed: every profile's file, in the new place
			if (this.#options.backupPath.changedWhileClosed?.()) {
				const timer = setTimeout(() => void this.backupAll().catch((e: unknown) => log.warn('workspace', `Can’t write the backup files: ${errorMessage(e)}`)), this.#backupDelayMs);
				const stop = stopWatchingClose;
				stopWatchingClose = () => (clearTimeout(timer), stop());
			} else this.#scheduleBackup();
		}
		return () => {
			stopWatchingTabs();
			stopWatchingClose();
			clearTimeout(this.#backupTimer);
			for (const other of this.#others.values()) void other.then((w) => w.#dispose()).catch(() => undefined);
		};
	}

	// ------------------------------------------------------------------ import and export

	/** Plans merging a file into the working copy; nothing changes until `applyImport`. */
	planImport(fileName: string, text: string): ImportCandidate<D, Plan> {
		const source = { fileName, from: this.#current.working };
		// (a file's profile block isn't the app's: `planImportFile` follows it)
		const result = this.#format.parse(takeProfileBlock(text).text);
		if (!result.ok) return { ...source, ok: false, errors: result.errors };
		return { ...source, ok: true, plan: this.#format.planImport(source.from, result.data), warnings: result.warnings };
	}

	/** Desktop app: lets the user pick a file and plans importing it. Null if canceled. */
	async chooseImport(): Promise<ImportCandidate<D, Plan> | null> {
		const path = await this.#options.files.chooseExistingFile(`Import a ${this.#options.files.fileTypeName}`);
		return path ? this.planImportFile(fileNameOf(path), await readFile(path)) : null;
	}

	/**
	 * Plans importing a file as `planImport` does, into the profile it belongs to (2026-12-16): its
	 * profile block (`withProfileBlock`; before that, the start of the data set id in a backup file's
	 * name, `profileBackupPath`). A profile here with that data set: merged into it, shown when applied
	 * (`profile`; `nameInFile` when the file names it otherwise: `applyImport` keeps either). None: a
	 * new profile with the file's data set, so it stays the same profile on every device; one deleted
	 * (it never comes back) or known only by the file name's start of the id: a new data set, named as
	 * in the file (else `newName`). A file of no profile: into the profile shown, or a new one if there's none.
	 */
	async planImportFile(fileName: string, text: string, newName = 'Imported'): Promise<ImportCandidate<D, Plan>> {
		const { text: data, profile: block } = takeProfileBlock(text);
		const prefix = block?.id ?? backupFileProfile(fileName);
		if (this.#inner || (prefix === null && !this.#none)) return this.planImport(fileName, data);
		const datasetOf = (p: Profile) => this.#datasetNow(p.pid) ?? p.dataset;
		const match = prefix === null ? undefined : this.profiles.find((p) => (block ? datasetOf(p)?.id === block.id : datasetOf(p)?.id.startsWith(prefix)));
		const fileNamed = block?.name || '';
		let profile: ImportProfile;
		let from: D;
		if (match) {
			const name = datasetOf(match)?.name ?? '';
			profile = { pid: match.pid, name, ...(fileNamed && fileNamed !== name ? { nameInFile: fileNamed } : {}) };
			from = match.current ? this.#current.working : (await this.profileStore(match.pid)).data;
		} else {
			const name = fileNamed || newName.trim().slice(0, 64) || 'Imported';
			const reuse = block && !this.deletedProfiles.some((d) => d.id === block.id);
			profile = { pid: null, name, ...(reuse ? { dataset: { ...block, name } } : {}) };
			from = this.#format.empty;
		}
		const result = this.#format.parse(data);
		if (!result.ok) return { fileName, from, profile, ok: false, errors: result.errors };
		return { fileName, from, profile, ok: true, plan: this.#format.planImport(from, result.data), warnings: result.warnings };
	}

	/**
	 * Applies a planned import; it can be undone until the next change. One into a profile
	 * (`profile`) shows that profile first, or makes it; `name: 'file'` takes the name the file gives
	 * it (`nameInFile`), else the profile keeps its own.
	 */
	applyImport(candidate: ImportCandidate<D, Plan> & { ok: true }, { name = 'here' }: { name?: 'here' | 'file' } = {}): Promise<void> {
		const target = candidate.profile;
		if (target && !this.#inner) return this.#oneAtATime(() => this.#importInto(target, candidate, name === 'file' ? (target.nameInFile ?? null) : null));
		return this.#serial(async () => {
			if (this.#current.working !== candidate.from) throw new Error('Your data changed in the meantime. Please try again.');
			await this.#commit({ working: candidate.plan.next, fileName: candidate.fileName }, this.#current);
		});
	}

	async #importInto(target: ImportProfile, candidate: ImportCandidate<D, Plan> & { ok: true }, rename: string | null): Promise<void> {
		let pid = target.pid;
		const changed = () => new Error('The profiles changed in the meantime. Please try again.');
		if (pid === null) {
			const dataset = target.dataset;
			// (the file's data set came meanwhile, e.g. by sync, or was deleted: planned anew)
			if (dataset && (this.profileOf(dataset.id) !== null || this.deletedProfiles.some((d) => d.id === dataset.id))) throw changed();
			pid = await this.#addProfile(dataset ?? { id: newDatasetId(), name: target.name, renamedAt: Date.now() });
		} else if (!this.profiles.some((p) => p.pid === pid)) throw new Error('That profile doesn’t exist any more.');
		await this.#switch(pid);
		await this.#serial(async () => {
			// (shown now: its data as loaded, the same as planned from unless it changed meanwhile)
			if (this.#serialize(this.#current.working) !== this.#serialize(candidate.from)) throw new Error('Your data changed in the meantime. Please try again.');
			await this.#commit({ working: candidate.plan.next, fileName: candidate.fileName }, this.#current);
		});
		if (rename) await this.renameDataset(rename);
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
		// (the suggestion is this profile's own file: its id isn't part of the setting, else it doubles)
		path = path && path.replace(/ \([0-9a-f]{12}\)(\.[^./\\]*)?$/, '$1');
		this.#options.backupPath.set(path);
		this.#backedUp = null;
		this.backupError = null;
		clearTimeout(this.#backupTimer);
		// (every profile's file goes to the new place at once, not only at its next change; a failure
		// shows in `backupError`, the path is set all the same)
		if (path) await this.backupAll().catch((e: unknown) => log.warn('workspace', `Can’t write the backup files: ${errorMessage(e)}`));
	}

	/**
	 * Lets the user choose the backup file (the current one, or one in the Documents folder, is
	 * suggested) and sets it; canceling changes nothing. Throws if the dialog fails.
	 */
	async chooseBackupFile(): Promise<void> {
		const files = this.#options.files;
		const path = await files.chooseFileToSave('Back up to', this.#options.backupPath.get() || (await files.suggestedBackupPath()));
		if (path) await this.setBackupPath(path);
	}

	/** Writes the backup file now (if there is one). A failure shows in `backupError`, and is retried on the next change. */
	backupNow(): Promise<void> {
		return this.#writeBackup(false).then(() => undefined);
	}

	/**
	 * Desktop app: writes every profile's backup file now, also unchanged ones (e.g. the user asked for
	 * it, or the backup path changed). Throws the first failure (each shows in its `backupError` too).
	 * Never call it from inside a `#oneAtATime` or `#serial` task: it queues one per profile.
	 */
	async backupAll(): Promise<void> {
		if (!this.isDesktop || !this.#options.backupPath.get()) return;
		await this.settled();
		let failure = await this.#writeBackup(true);
		if (!this.#inner)
			for (const { pid } of this.profiles) {
				// (one at a time with deleting and switching: a profile deleted meanwhile isn't brought
				// back, and the one shown now is the app's workspace's to write)
				const result = await this.#oneAtATime(async () => {
					if (pid === this.#pid || this.#deleting.has(pid) || !this.profiles.some((p) => p.pid === pid)) return null;
					// (deleted on another device, which the index here doesn't say yet: nothing to write)
					const other = await this.profileStore(pid).catch(() => null);
					return other ? other.#writeBackup(true) : null;
				}).catch((e: unknown) => errorMessage(e));
				failure ??= result;
			}
		if (failure) throw new Error(failure);
	}

	/** Writes the backup file if it's due (`force`: also unchanged); returns the failure, if any */
	#writeBackup(force: boolean): Promise<string | null> {
		clearTimeout(this.#backupTimer);
		this.#backupTimer = undefined;
		return this.#serial(async () => {
			const path = this.backupPath;
			if (!this.isDesktop || !path || this.#notShown || this.#none) return null;
			const data = this.#current.working;
			const unchanged = data === this.#backedUp && path === this.#backedUpPath && this.dataset === this.#backedUpDataset;
			// (no data, e.g. just cleared: the backup keeps the last data instead, as a way back)
			if ((unchanged && !force) || this.#format.isEmpty(data)) return null;
			try {
				await writeFile(path, this.#fileText(data));
				this.#backedUp = data;
				this.#backedUpPath = path;
				this.#backedUpDataset = this.dataset;
				this.backupError = null;
				return null;
			} catch (e) {
				return (this.backupError = errorMessage(e));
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
		// (a profile's own workspace: the app's writes it while it shows that profile)
		if (!this.isDesktop || !this.backupPath || this.#parentShows?.()) return;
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
			const hadDataset = this.#dataset !== null;
			this.#dataset = null;
			if (hadDataset) this.#datasetSaved();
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

	/** The data set changed (renamed here: null; a sync: its peer) */
	#emitDataset(peer: string | null): void {
		for (const listener of this.#datasetListeners) listener(peer);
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
		// (no profile: one is made, e.g. for a device on an older version that syncs its data here)
		if (this.#none && !this.#inner) {
			return this.#oneAtATime(async () => {
				if (this.#none) await this.#makeFirstHere({ id: newDatasetId(), name: defaultName.trim() || 'Data', renamedAt: 0 });
			}).then(() => this.#ensureDatasetHere(defaultName));
		}
		return this.#ensureDatasetHere(defaultName);
	}

	#ensureDatasetHere(defaultName: string): Promise<Dataset> {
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
			this.#emitDataset(null);
		});
	}

	/** `SyncStore`: a newer name of this data set chosen elsewhere (Keel's desktop app) */
	adoptDataset(dataset: Dataset): Promise<boolean> {
		return this.#serial(async () => {
			const mine = this.#dataset;
			if (!this.ready || this.unreadable || this.#none || !mine || mine.id !== dataset.id || dataset.renamedAt <= mine.renamedAt) return false;
			const name = String(dataset.name).trim().slice(0, 64);
			if (name === '') return false;
			await this.#commit(this.#current, this.#beforeImport, undefined, null, { id: mine.id, name, renamedAt: dataset.renamedAt });
			this.#emitDataset(null);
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
				if (result.dataset) this.#emitDataset(peer);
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
		const beforeDataset = this.#dataset;
		const [storedWorking, storedBeforeImport] = [this.#storedWorking, this.#storedBeforeImport];
		await this.load();
		// (another tab may have synced too)
		this.#bases.clear();
		this.revision++;
		// (only a real change: a save of the bases alone, e.g. another writer's sync round, changes nothing here)
		if (this.#serialize(this.#current.working) !== this.#serialize(before)) {
			this.#emit(null);
			// (e.g. the profile's own workspace saved what a sync brought: backed up as an edit is)
			this.#scheduleBackup();
		} else {
			// (the same objects as before: the records layout then writes only what an edit changes)
			this.#current = { ...this.#current, working: before };
			if (storedWorking === before) {
				this.#storedWorking = storedWorking;
				this.#storedBeforeImport = storedBeforeImport;
			}
		}
		if (this.#dataset?.id !== beforeDataset?.id || this.#dataset?.name !== beforeDataset?.name) {
			this.#emitDataset(null);
			// (the file names it: e.g. renamed by a sync, through the profile's own workspace)
			this.#scheduleBackup();
		}
	}


	// ------------------------------------------------------------------ profiles

	/**
	 * The profiles (several data sets in the app, one shown at a time; see profiles.ts), in the
	 * order they were made. Before a second one is made: just the one there is.
	 */
	get profiles(): readonly Profile[] {
		const index = this.#index;
		if (this.#none) return [];
		if (!index || index.profiles.length === 0) return [{ pid: this.#pid, dataset: this.#dataset, current: true }];
		// (the shown one's data set as loaded; while another is being shown, the index's)
		return index.profiles.map((p) => ({ pid: p.pid, dataset: p.pid === this.#pid && this.#loadedPid === this.#pid ? this.#dataset : (p.dataset ?? null), current: p.pid === this.#pid }));
	}

	/** The profiles deleted (on any device: each one is deleted everywhere), by data set id */
	get deletedProfiles(): readonly DeletedProfile[] {
		return this.#index?.deleted ?? [];
	}

	/** Calls `listener` when the profiles changed (made, deleted, renamed, another shown). Returns a function to stop. */
	onProfilesChange(listener: () => void): () => void {
		this.#profilesListeners.add(listener);
		return () => this.#profilesListeners.delete(listener);
	}

	#profilesChanged(): void {
		this.profilesRevision++;
		for (const listener of this.#profilesListeners) listener();
	}

	/** Counts changes of the profiles (reactive: `profiles` is a getter of non-reactive parts too) */
	profilesRevision = $state(0);

	/** Profile changes (made, deleted, taken from another device), one at a time */
	#profilesQueue: Promise<unknown> = Promise.resolve();

	#oneAtATime<T>(task: () => Promise<T>): Promise<T> {
		const run = this.#profilesQueue.then(task, task);
		this.#profilesQueue = run.catch(() => undefined);
		return run;
	}

	/** The index as stored, or one made from what there is (only the first profile) */
	async #readIndex(): Promise<{ index: ProfileIndex; revision: number }> {
		const stored = readIndex(await this.#firstStorage().readValue(indexKey(this.#options.storage)));
		const dataset = this.#pid === '' ? this.#dataset : null;
		const first = dataset ? { pid: '', dataset } : { pid: '' };
		// (none listed, but the first profile's data counts, e.g. an older version wrote it: it's listed)
		if (stored) return { index: stored.profiles.length === 0 && !this.#none && this.#pid === '' && this.ready ? { ...stored, current: '', profiles: [first] } : stored, revision: stored.revision ?? 0 };
		return { index: { v: 1, current: '', profiles: this.#none ? [] : [first], deleted: [] }, revision: 0 };
	}

	/** Reads the index; at the first loading, its current profile is shown (later only `switchProfile` shows another) */
	async #loadIndex(show: boolean): Promise<void> {
		let stored = readIndex(await this.#firstStorage().readValue(indexKey(this.#options.storage)));
		// (reads may finish out of order, e.g. over the desktop app's IPC: an older one than what's known is ignored,
		// so a deleted profile isn't listed again; an index that's gone, e.g. a damaged store started anew, is taken)
		if (stored && this.#index && (stored.revision ?? 0) < (this.#index.revision ?? 0)) stored = this.#index;
		this.#index = stored;
		// (deleted elsewhere, e.g. by the app's window while Keel syncs: their workspaces save nothing more)
		// (the first one made again elsewhere: usable here again)
		if (stored?.profiles.some((p) => p.pid === '')) this.#firstMadeAgain();
		for (const [pid, other] of this.#others) {
			// (with none listed, the first one's keys may still be a profile, e.g. an older version wrote there)
			if (stored?.profiles.some((p) => p.pid === pid) ?? pid === '') continue;
			if (pid === '' && stored?.profiles.length === 0) {
				// (unless it's the deleted one's: its sync rounds write nothing back)
				const first = this.#loadedOthers.get('');
				const id = first ? first.#dataset?.id : undefined;
				if (!id || !stored.deleted.some((d) => d.id === id)) continue;
			}
			this.#others.delete(pid);
			this.#loadedOthers.delete(pid);
			this.#deleting.add(pid);
			void other.then((w) => ((w.#deleted = true), w.#dispose())).catch(() => undefined);
		}
		const pid = stored?.current ?? '';
		if (show && pid !== this.#pid) this.#show(pid);
	}

	/** Changes the index (read anew: another tab or Keel may have changed it), saved with its revision check */
	async #changeIndex(change: (index: ProfileIndex) => ProfileIndex): Promise<ProfileIndex> {
		for (let tries = 1; ; tries++) {
			const { index, revision } = await this.#readIndex();
			const next = { ...change(index), v: 1 as const, revision: revision + 1 };
			try {
				await this.#firstStorage().writeValue(indexKey(this.#options.storage), revision, next);
				this.#index = next;
				this.#profilesChanged();
				return next;
			} catch (e) {
				if (!(e instanceof StaleWorkspaceError) || tries >= 5) throw e;
			}
		}
	}

	/** A profile's data set was saved (by this workspace, or one of the other profiles'): the index lists it */
	#datasetSaved(): void {
		if (this.#inner) return this.#parentDatasetSaved?.();
		void this.#noteDataset(this.#pid);
	}

	/** An inner profile's workspace: tells the app's workspace its data set was saved */
	#parentDatasetSaved: (() => void) | null = null;
	/** An inner profile's workspace: whether the app's workspace shows its profile (then that one writes the backup) */
	#parentShows: (() => boolean) | null = null;
	/** An inner profile's workspace whose profile was deleted: it saves nothing more */
	#deleted = false;

	/** `SyncStore`: a profile's own workspace whose profile was deleted */
	get gone(): boolean {
		return this.#deleted;
	}
	/** Another profile is being shown, or showing it failed (its data couldn't be read): nothing is saved */
	#notShown = $state(false);
	/** Another profile is being loaded (not failed: Settings doesn't say it can't be read meanwhile) */
	#showing = $state(false);

	/** Showing the chosen profile failed (its data can't be read): nothing can be edited or exported until another one is shown */
	get showFailed(): boolean {
		return this.#notShown && !this.#showing;
	}

	/** A profile's data set now (the shown one's, or its own workspace's) */
	#datasetNow(pid: ProfileId): Dataset | null | undefined {
		if (pid === this.#pid && this.#loadedPid === pid) return this.#dataset;
		const other = this.#loadedOthers.get(pid);
		return other ? other.#dataset : undefined;
	}

	/** Profiles being deleted (or deleted): no workspace is made for them any more */
	readonly #deleting = new Set<ProfileId>();

	/** The first profile is (being) made again (its pid is always ''): usable again, and a workspace kept from the deleted one goes */
	#firstMadeAgain(): void {
		this.#deleting.delete('');
		const stale = this.#loadedOthers.get('');
		if (!stale || !stale.#deleted) return;
		this.#others.delete('');
		this.#loadedOthers.delete('');
		stale.#dispose();
	}

	/** The other profiles' workspaces loaded so far (`#others`' settled values) */
	readonly #loadedOthers = new Map<ProfileId, Workspace<D, Plan, N>>();

	async #noteDataset(pid: ProfileId): Promise<void> {
		// (only the first profile, no index yet: nothing to note, `profiles` shows it as it is)
		if (!this.#index) return this.#profilesChanged();
		await this.#changeIndex((i) =>
			// (the data set as it is when the index is written: a newer change never loses to an older one)
			({
				...i,
				profiles: i.profiles.map((p) => {
					if (p.pid !== pid) return p;
					const dataset = this.#datasetNow(pid);
					return dataset === undefined ? p : dataset ? { pid, dataset } : { pid };
				}),
			}),
		).catch((e: unknown) => log.warn('workspace', `Can’t note the profile’s data set: ${errorMessage(e)}`));
	}

	/** Shows another profile's storage (inside `#serial`, or at the first loading) */
	#show(pid: ProfileId): void {
		this.#stopStorageWatch?.();
		this.#stopStorageWatch = null;
		if (this.#pid === '' && !this.#first) this.#first = this.#storage;
		else if (this.#storage !== this.#first) this.#storage.close();
		this.#pid = pid;
		this.#loadedPid = null;
		this.#storage = pid === '' && this.#first ? this.#first : this.#makeStorage(pid);
		if (this.#watching) this.#watchStorage();
	}

	/**
	 * A profile's own workspace, for sync (`profileStore`): made and loaded once, then kept (the
	 * app's workspace shows a profile as a second writer on the same keys, as another tab would)
	 */
	#other(pid: ProfileId): Promise<Workspace<D, Plan, N>> {
		let other = this.#others.get(pid);
		if (!other) {
			const workspace = new Workspace<D, Plan, N>({ ...this.#options, profile: pid, backupPath: { get: () => this.#options.backupPath.get(), set: () => undefined } });
			workspace.#parentDatasetSaved = () => void this.#noteDataset(pid);
			workspace.#parentShows = () => this.#pid === pid;
			other = workspace.load().then(() => {
				workspace.watch();
				this.#loadedOthers.set(pid, workspace);
				return workspace;
			});
			other.catch(() => this.#others.delete(pid));
			this.#others.set(pid, other);
		}
		return other;
	}

	/** A profile's own workspace is no longer needed (its profile was deleted, or the app stops) */
	#dispose(): void {
		this.#stopWatch?.();
		this.#stopWatch = null;
		clearTimeout(this.#backupTimer);
		this.#storage.close();
	}

	/** The profile with this data set, if there is one */
	profileOf(datasetId: string): ProfileId | null {
		// (a profile's own workspace knows its data set before the index does)
		return this.profiles.find((p) => (this.#datasetNow(p.pid)?.id ?? p.dataset?.id) === datasetId)?.pid ?? null;
	}

	/**
	 * Shows another profile: what's held back is saved first, its backup is written, and undo starts
	 * over. Its data replaces what's shown (`onChange`), as its data set does (`onDatasetChange`).
	 * Throws if its data can't be read (then nothing can be edited until another one is shown).
	 */
	switchProfile(pid: ProfileId): Promise<void> {
		if (this.#inner) return Promise.reject(new Error('keel/workspace: a profile’s own workspace has no profiles'));
		// (one at a time with deleting: a profile deleted meanwhile isn't shown)
		return this.#oneAtATime(() => this.#switch(pid));
	}

	async #switch(pid: ProfileId): Promise<void> {
		await this.flushBackup();
		await this.#serial(async () => {
			if (pid === this.#pid && !this.#notShown) return;
			const { index } = await this.#readIndex();
			if (!index.profiles.some((p) => p.pid === pid)) throw new Error('That profile doesn’t exist any more.');
			await this.#changeIndex((i) => ({ ...i, current: pid }));
			await this.#showLoaded(pid);
		});
	}

	/** Shows a profile's storage and loads it (inside `#serial`) */
	async #showLoaded(pid: ProfileId): Promise<void> {
		this.#show(pid);
		const before = this.#current.working;
		this.#notShown = true;
		// (what Settings shows follows at once, also if loading fails)
		this.#profilesChanged();
		this.#bases.clear();
		this.#undo = [];
		this.#redo = [];
		this.#backedUp = null;
		this.backupError = null;
		this.#showing = true;
		try {
			await this.load();
		} finally {
			this.#showing = false;
		}
		this.#notShown = false;
		// (the app shows other data; that profile's data didn't change: sync isn't told)
		if (this.#current.working !== before) for (const listener of this.#listeners) listener(null);
		for (const listener of this.#datasetListeners) listener(null);
		this.#profilesChanged();
	}

	/**
	 * Makes a new, empty profile named `name` (not shown yet: `switchProfile`; the first one, when
	 * there's none, is shown at once). Returns its id.
	 */
	createProfile(name: string): Promise<ProfileId> {
		const trimmed = name.trim();
		if (trimmed === '') return Promise.reject(new Error('The name can’t be empty.'));
		if (this.#inner) return Promise.reject(new Error('keel/workspace: a profile’s own workspace has no profiles'));
		return this.#oneAtATime(() => this.#addProfile({ id: newDatasetId(), name: trimmed.slice(0, 64), renamedAt: Date.now() }));
	}

	/** The first profile, when there's none: in the app's own keys (an older version sees its data), shown at once */
	async #makeFirst(dataset: Dataset): Promise<ProfileId> {
		const made = this.#none && (await this.#makeFirstHere(dataset));
		if (made) return '';
		// (meanwhile there is one, e.g. made by another tab or Keel: this one is another profile)
		const known = this.profileOf(dataset.id);
		if (known !== null) return known;
		if (this.#none) throw new Error('The profiles changed meanwhile: try again.');
		return this.#addOther(dataset);
	}

	/** Makes the first profile if there's still none (false: there's one now) */
	async #makeFirstHere(dataset: Dataset): Promise<boolean> {
		const made = await this.#serial(async () => {
			if (!this.#none) return false;
			// (read anew: another tab, Keel or an older version may have written meanwhile)
			await this.#showLoaded('');
			if (!this.#none) return false;
			this.#firstMadeAgain();
			// what the first profile's keys still hold isn't a profile (see `#counts`): replaced by an
			// empty one, its bases forgotten, at the revision just read (a write since fails the save,
			// and the task runs again on what's there then); listed only once saved
			const next: Snapshot<D> = { working: this.#format.empty, fileName: null };
			this.#storedWorking = null;
			this.#savedRevision = await this.#save(next, null, 'forget all', dataset);
			let lost = false;
			await this.#changeIndex((i) => {
				// (another tab or Keel made one meanwhile)
				if (i.profiles.length > 0) return ((lost = true), i);
				return { ...i, current: '', profiles: [{ pid: '', dataset }] };
			});
			if (lost) {
				await this.#showLoaded(this.#index?.profiles[0]?.pid ?? '');
				return false;
			}
			this.#none = false;
			this.#dataset = dataset;
			this.#datasetSaved();
			this.#storedWorking = next.working;
			this.#storedBeforeImport = null;
			this.#bases.clear();
			this.#undo = [];
			this.#redo = [];
			const changed = next.working !== this.#current.working;
			this.#current = next;
			this.#beforeImport = null;
			if (changed) this.#emit(null);
			return true;
		});
		if (!made) return false;
		this.#emitDataset(null);
		this.#profilesChanged();
		return true;
	}

	async #addProfile(dataset: Dataset): Promise<ProfileId> {
		if (this.#none) return this.#makeFirst(dataset);
		return this.#addOther(dataset);
	}

	/** Another profile, in keys of its own */
	async #addOther(dataset: Dataset): Promise<ProfileId> {
		const pid = newProfileId();
		await this.#changeIndex((i) => ({ ...i, profiles: [...i.profiles, { pid, dataset }] }));
		const workspace = await this.#other(pid);
		await workspace.#serial(() => workspace.#commit(workspace.#current, null, undefined, null, dataset));
		return pid;
	}

	/**
	 * The profile for a data set another device has (sync): the one there is, else a new one (with
	 * none here, e.g. a new install: the first). Null if it was deleted (then the other device
	 * deletes it too).
	 *
	 * `from`: the other device (`peer`) keeps a base for this data set from this device (`empty`: it
	 * has no data there). A profile here without a data set that keeps a base for that device (they
	 * synced before data sets existed) becomes it, data and all. One that got a data set of its own
	 * for that (both never named): one id is kept, as sync agrees on one (the one with data if the
	 * other has none, else the smaller), so all devices end up with it; null while the other device
	 * takes this side's (it tells it next). `theirs`: the data sets the other device has or deleted (a
	 * profile here with one of them synced with it under that one: never taken).
	 */
	ensureProfile(dataset: Dataset, from?: { readonly peer: string; readonly empty: boolean; readonly theirs?: ReadonlySet<string> }): Promise<ProfileId | null> {
		if (this.#inner) return Promise.reject(new Error('keel/workspace: a profile’s own workspace has no profiles'));
		return this.#oneAtATime(async () => {
			if (this.deletedProfiles.some((d) => d.id === dataset.id)) return null;
			const known = this.profileOf(dataset.id);
			if (known !== null) return known;
			if (from !== undefined) {
				const { peer } = from;
				// (one without a data set first; then one that made its own for that device, never named)
				const candidates = [...this.profiles].sort((a, b) => Number(a.dataset !== null) - Number(b.dataset !== null));
				for (const p of candidates) {
					if (p.dataset && p.dataset.renamedAt !== 0) continue;
					const target = p.pid === this.#pid && this.#loadedPid === p.pid ? this : await this.#other(p.pid).catch(() => null);
					if (!target) continue;
					const outcome = await target.#serial(async (): Promise<'adopted' | 'theirs take mine' | null> => {
						if (!target.ready || target.unreadable || (await target.#base(peer)) === null) return null;
						const mine = target.#dataset;
						if (mine && !(mine.renamedAt === 0 && dataset.renamedAt === 0)) return null;
						// (that device has this one's data set, or deleted it: its base is from syncing that one, not from before data sets)
						if (mine && from.theirs?.has(mine.id)) return null;
						if (mine) {
							// (as sync's `agreeOn`: the one with data if the other has none, else the smaller id)
							const mineEmpty = target.#format.isEmpty(target.#current.working);
							const keepMine = mineEmpty !== from.empty ? from.empty : mine.id < dataset.id;
							if (keepMine) return 'theirs take mine';
						}
						await target.#commit(target.#current, target.#beforeImport, undefined, null, dataset);
						return 'adopted';
					});
					if (outcome === null) continue;
					if (outcome === 'theirs take mine') return null;
					target.#emitDataset(null);
					// (listed at once: a second message for it mustn't make another profile)
					await this.#noteDataset(p.pid);
					return p.pid;
				}
			}
			return this.#addProfile(dataset);
		});
	}

	/**
	 * Deletes a profile on this device; sync deletes it on every other device too (`at`: when it was
	 * deleted, where that was; default now). The shown one: another is shown first; the only one:
	 * its data is cleared (a new, empty profile). Its backup file stays, as a way back.
	 */
	deleteProfile(pid: ProfileId, at = Date.now()): Promise<void> {
		if (this.#inner) return Promise.reject(new Error('keel/workspace: a profile’s own workspace has no profiles'));
		return this.#oneAtATime(() => this.#deleteProfile(pid, at));
	}

	async #deleteProfile(pid: ProfileId, at: number): Promise<void> {
		const profile = this.profiles.find((p) => p.pid === pid);
		if (!profile) return;
		this.#deleting.add(pid);
		const id = this.#datasetNow(pid)?.id ?? profile.dataset?.id;
		const tombstone = (deleted: readonly DeletedProfile[]) => (id && !deleted.some((d) => d.id === id) ? [...deleted, { id, at }].slice(-MAX_DELETED) : deleted);
		if (pid === this.#pid) {
			const next = this.profiles.find((p) => p.pid !== pid);
			if (!next) {
				// (the only one: then there's no profile, until the user makes one or sync brings one)
				await this.flushBackup();
				await this.#changeIndex((i) => ({ ...i, current: '', profiles: [], deleted: tombstone(i.deleted) }));
				await this.#disposeOther(pid);
				await this.#destroyKeys(pid).catch((e: unknown) => log.warn('workspace', `The deleted profile’s data couldn’t be removed: ${errorMessage(e)}`));
				await this.#serial(() => this.#showLoaded(''));
				return;
			}
			await this.#switch(next.pid);
		}
		// (remembered first: if deleting its data fails, it's still gone from the list and stays gone)
		await this.#changeIndex((i) => ({ ...i, profiles: i.profiles.filter((p) => p.pid !== pid), deleted: tombstone(i.deleted) }));
		await this.#disposeOther(pid);
		await this.#destroyKeys(pid).catch((e: unknown) => log.warn('workspace', `The deleted profile’s data couldn’t be removed: ${errorMessage(e)}`));
	}

	/** A deleted profile's own workspace (for sync) saves nothing more */
	async #disposeOther(pid: ProfileId): Promise<void> {
		const other = this.#others.get(pid);
		this.#others.delete(pid);
		this.#loadedOthers.delete(pid);
		const workspace = await other?.catch(() => null);
		if (workspace) {
			await workspace.settled();
			workspace.#deleted = true;
			workspace.#dispose();
		}
	}

	/** Deletes a profile's keys (whether its data can be read or not) */
	async #destroyKeys(pid: ProfileId): Promise<void> {
		const storage = this.#makeStorage(pid);
		const key = profileStorage(this.#options.storage, pid);
		const mainKey = key.layout === 'single' ? key.key : key.headKey;
		try {
			for (let tries = 1; ; tries++) {
				const stored = (await storage.readValue(mainKey)) as { revision?: unknown } | undefined;
				try {
					await storage.destroy(typeof stored?.revision === 'number' ? stored.revision : 0);
					return;
				} catch (e) {
					if (!(e instanceof StaleWorkspaceError) || tries >= 5) throw e;
				}
			}
		} finally {
			storage.close();
		}
	}

	/**
	 * Another device deleted the profile with this data set (sync): deleted here too, and remembered,
	 * so it never comes back from a device that still has it
	 */
	profileDeleted(datasetId: string, at: number): Promise<void> {
		return this.#oneAtATime(async () => {
			const pid = this.profileOf(datasetId);
			if (pid !== null) return this.#deleteProfile(pid, at);
			if (this.deletedProfiles.some((d) => d.id === datasetId)) return;
			await this.#changeIndex((i) => ({ ...i, deleted: [...i.deleted, { id: datasetId, at }].slice(-MAX_DELETED) }));
		});
	}

	/**
	 * Merges a profile into another (e.g. the same thing started on two devices): its data is added
	 * to the other's as an import adds a file's (the app's `planImport`), then it's deleted, on every
	 * device. Undo doesn't cover it; the deleted profile's backup file stays.
	 */
	mergeProfile(from: ProfileId, into: ProfileId): Promise<void> {
		if (this.#inner) return Promise.reject(new Error('keel/workspace: a profile’s own workspace has no profiles'));
		if (from === into) return Promise.reject(new Error('A profile can’t be merged into itself.'));
		return this.#oneAtATime(async () => {
			if (!this.profiles.some((p) => p.pid === from) || !this.profiles.some((p) => p.pid === into)) throw new Error('That profile doesn’t exist any more.');
			// (the shown one: what's held back and being saved is in first, read from the app's workspace)
			let source: D;
			if (from === this.#pid) {
				await this.settled();
				if (!this.ready || this.#notShown) throw new Error('The data isn’t loaded.');
				source = this.#current.working;
			} else source = (await this.#other(from)).#current.working;
			const merge = async (w: Workspace<D, Plan, N>) =>
				w.#serial(async () => {
					const next = this.#format.planImport(w.#current.working, source).next;
					if (next !== w.#current.working) await w.#commit({ ...w.#current, working: next }, null);
				});
			// (the shown one: through the app's workspace, so it shows at once; else its own)
			await merge(into === this.#pid ? this : await this.#other(into));
			// (merged away while shown: the profile it went into is shown)
			if (from === this.#pid) await this.#switch(into);
			await this.#deleteProfile(from, Date.now());
		});
	}

	/**
	 * A profile's data for sync: its own workspace (made once, then kept; the app's workspace shows
	 * a profile as a second writer on the same keys). Throws if the profile isn't there any more.
	 */
	async profileStore(pid: ProfileId): Promise<Workspace<D, Plan, N>> {
		if (this.#inner) throw new Error('keel/workspace: a profile’s own workspace has no profiles');
		if (this.#deleting.has(pid) || !this.profiles.some((p) => p.pid === pid)) throw new Error('That profile doesn’t exist any more.');
		const w = await this.#other(pid);
		// (its data was removed: deleted elsewhere, the index doesn't say so here yet)
		if (w.#deleted) throw new Error('That profile doesn’t exist any more.');
		return w;
	}

	/**
	 * A profile's data set and whether it has data (loads its own workspace); `based`: whether it
	 * keeps a base for device `peer` (they synced before)
	 */
	async profileState(pid: ProfileId, peer?: string): Promise<{ dataset: Dataset | null; empty: boolean; based: boolean }> {
		const w = await this.profileStore(pid);
		// (as sync reads it: a base that can't be read counts as none)
		const based = peer !== undefined && (await w.#serial(() => w.#base(peer))) !== null;
		return { dataset: w.#dataset, empty: this.#format.isEmpty(w.#current.working), based };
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
					const pid = this.#pid;
					await this.#reload();
					// (the profile was deleted elsewhere meanwhile, another one is shown: not done there instead)
					if (this.#pid !== pid) throw new Error('That profile was deleted meanwhile.');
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
		if (!this.ready || this.#notShown || this.#deleted) throw new Error('The data isn’t loaded.');
		if (this.#none) throw new Error('Make a profile first.');
		this.#savedRevision = await this.#save(next, beforeImport, base, dataset);
		const datasetChanged = dataset !== this.#dataset;
		this.#dataset = dataset;
		// (the index lists each profile's data set: kept up to date)
		if (datasetChanged) this.#datasetSaved();
		this.#storedWorking = next.working;
		this.#storedBeforeImport = beforeImport;
		const changed = next.working !== this.#current.working;
		this.#current = next;
		this.#beforeImport = beforeImport;
		if (changed) {
			this.#scheduleBackup();
			this.#emit(cause);
		} else if (datasetChanged) this.#scheduleBackup();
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
