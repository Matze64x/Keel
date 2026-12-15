/**
 * The app's data in the browser storage (IndexedDB; the desktop app: files in its data folder): the working copy, saved before it's shown,
 * undo/redo, import (planned, applied, undone) and export, the desktop app's backup file, clearing,
 * other tabs, and the peers' bases for sync (saved with the working copy in one transaction).
 * The app subclasses `Workspace` with its data format, storage keys and names.
 */
export { FileBackend, IndexedDbBackend, type StorageBackend, type StoreCheck, type StoreInvoke, type StoreKeys, type StoreOp, type StoreRead } from './backend';
export { RecordsStorage, SingleStorage, StaleWorkspaceError, type BaseUpdate, type RecordChanges, type RecordsStorageKeys, type StoredBaseText, type StoredSnapshot, type StoredWorkspace } from './storage';
export type {
	BackupPathSetting,
	ChangeListener,
	DataFormat,
	Dataset,
	ImportCandidate,
	ImportProfile,
	ImportSource,
	Issue,
	ParseResult,
	RecordsLayout,
	StoredBase,
	StoredRecord,
	SyncStore,
	WorkspaceOptions,
	WorkspaceStorage,
} from './types';
export { UnreadableDataError, Workspace } from './workspace.svelte';
