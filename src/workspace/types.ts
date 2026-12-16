/** What `keel/workspace` needs to know about the app's data, its storage and its desktop side. */
import type { DesktopFiles } from '../desktop/tauri';
import type { StorageBackend, StoreKeys } from './backend';
import type { Dataset, Issue, ParseResult, StoredBase, SyncStore } from './data';

export type { Dataset, Issue, ParseResult, StoredBase, SyncStore };

/**
 * The app's data, as the workspace needs it. The data is immutable: a change makes new objects and
 * keeps the unchanged ones (the workspace compares by identity: whether the data changed, what undo
 * still applies to, which records a save writes, what the backup has).
 */
export interface DataFormat<D extends object, Plan extends { readonly next: D }> {
	/** No data (a new device) */
	readonly empty: D;
	/** Reads the app's file format */
	parse(text: string): ParseResult<D>;
	/** Writes the app's file format (the workspace keeps the text per data object) */
	serialize(data: D): string;
	/**
	 * The errors from `parse` say the text was written by a newer version of the app: updating it
	 * helps, clearing would lose the data (e.g. the first error is at `version` and says "newer
	 * version").
	 */
	isNewer(errors: readonly Issue[]): boolean;
	/** Plans merging a file's data (`theirs`) into the working copy; `next` is the result (the app's `core/sync.ts`) */
	planImport(working: D, theirs: D): Plan;
	/** Nothing worth backing up (e.g. just cleared: the backup keeps the last data instead, as a way back) */
	isEmpty(data: D): boolean;
	/**
	 * What clearing leaves of `current` (null: the stored data couldn't be read); default: `empty`.
	 * Return `empty` itself when nothing is kept.
	 */
	cleared?(current: D | null): D;
}

/** The records layout's view of a record */
export interface StoredRecord {
	readonly id: string;
}

/**
 * Where the workspace is stored (IndexedDB, Keel's shared store (src/kv), which all apps on one origin
 * share). The keys are literal: they're on users' devices, so they never change (and never derive
 * them); each must be the app's own (prefixed with its name).
 */
export type WorkspaceStorage<D> =
	/** Everything under one key: `{ current: { working, fileName }, beforeImport, revision }` */
	| { readonly layout: 'single'; readonly key: string }
	| RecordsLayout<D>;

/**
 * Each record (e.g. a game) under its own key as its line of the file, everything else under one
 * (`{ [headTextField]: text without the records, fileName, revision }`): a change writes only the
 * records that changed (by identity), and the snapshot before an import only when it changed.
 */
export interface RecordsLayout<D> {
	readonly layout: 'records';
	/** e.g. 'cogito-workspace-v2' */
	readonly headKey: string;
	/** The head's property with the text without records, e.g. 'withoutGames' */
	readonly headTextField: string;
	/** e.g. 'cogito-game-v2:' (followed by the record's id) */
	readonly recordPrefix: string;
	/** e.g. 'cogito-before-import-v2' */
	readonly beforeImportKey: string;
	/** An older single value (`{ current, beforeImport, revision }`), read when there's no head and deleted by the first save */
	readonly legacyKey?: string;
	/** The data's records (unchanged ones keep their object) */
	records(data: D): readonly StoredRecord[];
	/** A record's line in the file (e.g. `gameToJson`) */
	recordText(record: StoredRecord): string;
	/** The file text without the records (e.g. `serializeWithoutGames`) */
	textWithoutRecords(data: D): string;
	/** Puts record lines into the text without records (e.g. `withGames`) */
	textWithRecords(text: string, lines: readonly string[]): string;
	/** The stored text is in the current format: else everything is written anew once (record lines of an older format would read differently now) */
	isCurrentFormat(text: string): boolean;
}

/** The app's desktop backup setting (e.g. kept with its other settings in localStorage) */
export interface BackupPathSetting {
	get(): string | null;
	set(path: string | null): void;
	/** The path changed while the app was closed (e.g. Keel's desktop app set it): the start writes every profile's file */
	changedWhileClosed?(): boolean;
}

export interface WorkspaceOptions<D extends object, Plan extends { readonly next: D }, N> {
	readonly format: DataFormat<D, Plan>;
	readonly storage: WorkspaceStorage<D>;
	/** The prefix of the bases' keys (followed by the peer id), e.g. 'discipline-base-v1:' */
	readonly basePrefix: string;
	/** The BroadcastChannel telling the app's other tabs about a save, e.g. 'discipline-workspace' */
	readonly channel: string;
	/** The hash of a base's file text (the app's sync `hashText`), checked when a base is loaded */
	hash(text: string): string;
	/** The time an edit is made at, passed to it */
	now(): N;
	/** The name suggested for an export before any file was imported or exported, e.g. 'discipline.json' */
	readonly defaultFileName: string;
	/** The desktop app's dialogs (the import/export titles say "Import a <fileTypeName>") */
	readonly files: DesktopFiles;
	/** The desktop app's backup file (null: none) */
	readonly backupPath: BackupPathSetting;
	/** How long the backup waits after a change, so a burst of edits writes it once; default 3000 */
	readonly backupDelayMs?: number;
	/** How many edits can be undone; default 50 */
	readonly undoDepth?: number;
	/**
	 * Where the keys are kept (made with every key the storage uses); default: files in the desktop
	 * app (`FileBackend`), else IndexedDB. Keel's desktop app passes a file store in another app's folder.
	 */
	readonly backend?: (keys: StoreKeys) => StorageBackend;
	/**
	 * Internal (keel/workspace): this workspace is one profile's inside the app's workspace (its keys
	 * with `@<pid>`, no index of its own). Apps never pass it.
	 */
	readonly profile?: string;
}

export interface ImportSource<D> {
	readonly fileName: string;
	/** The data the plan was made from; applying is refused if the data changed since */
	readonly from: D;
	/** The profile it goes into (the file belongs to one; missing: the one shown) */
	readonly profile?: ImportProfile;
}

/** The profile an import goes into (`pid` null: a new one, named `name`; else the profile `name` names now) */
export interface ImportProfile {
	readonly pid: string | null;
	readonly name: string;
	/** A profile here that the file names otherwise: the file's name (`applyImport`'s `name: 'file'` takes it) */
	readonly nameInFile?: string;
	/** A new profile's data set, the file's (missing: a new one) */
	readonly dataset?: Dataset;
}

export type ImportCandidate<D, Plan> =
	| (ImportSource<D> & { readonly ok: true; readonly plan: Plan; readonly warnings: readonly Issue[] })
	| (ImportSource<D> & { readonly ok: false; readonly errors: readonly Issue[] });

/** A change of the working copy: `peer` is the device a sync came from (null: an edit, an import, another tab) */
export type ChangeListener = (peer: string | null) => void;
