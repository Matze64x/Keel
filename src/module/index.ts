/**
 * The app's merge logic, handed to Keel's desktop app (`keel/module`): one self-contained ES module
 * (`keel-module.js`) with the app's data format, merge, workspace keys and sync names, built by
 * `keel/module/vite` and written by the desktop app into its data folder at every start. Keel's
 * desktop app loads it to sync the app's data in the app's place while the app is closed, with the
 * same keel/workspace and keel/sync code the app runs.
 *
 * The app's entry (e.g. `src/keel-module.ts`) is plain TypeScript (no Svelte, no DOM, no Tauri;
 * the build refuses `.svelte`/`.svelte.ts` files and `@tauri-apps/*` in it):
 *
 * ```ts
 * import { defineKeelModule } from 'keel/module';
 * export default defineKeelModule({ keelModule: 1, workspace: { … }, files: { … }, sync: { … } });
 * ```
 *
 * The app builds its `Workspace` and `createSync` options from the same values, so they can't drift.
 * The module's shape is read by every later Keel: change it only additively (or raise `keelModule`).
 */
import { SYNC_PROTOCOL } from '../sync/protocol';
import type { SyncNames } from '../sync/options';
import type { SyncFormat } from '../sync/types';
import type { DataFormat, WorkspaceStorage } from '../workspace/types';

export const KEEL_MODULE_VERSION = 1;

/** What Keel's desktop app needs of an app to sync its data */
export interface KeelModule<D extends object = object, Plan extends { readonly next: D } = { readonly next: D }, S = unknown> {
	/** The module's shape: 1 */
	readonly keelModule: 1;
	/** keel/workspace's options: the data format, the stored keys (literal, as on users' devices) */
	readonly workspace: {
		readonly format: DataFormat<D, Plan>;
		readonly storage: WorkspaceStorage<D>;
		readonly basePrefix: string;
		readonly channel: string;
		hash(text: string): string;
		readonly defaultFileName: string;
	};
	/** keel/desktop's `DesktopFiles` names (the backup file) */
	readonly files: { readonly fileTypeName: string; readonly backupFileName: string };
	/** keel/sync's options: the format, merge and change summary, and the names */
	readonly sync: { readonly format: SyncFormat<D, S>; readonly names: SyncNames };
	/** What a round brought in, in words (e.g. "Entries: 3 added."), for Keel's log; default: the count */
	describe?(changes: S): string;
	/**
	 * The sync protocol of the keel/sync the app was built with (`defineKeelModule` adds it; missing:
	 * a module from before 2026-12-12, protocol 1): Keel syncs in the app's place only with the same
	 */
	readonly syncProtocol?: number;
}

/** The app's module, checked by its types, with the sync protocol of the app's keel/sync */
export function defineKeelModule<D extends object, Plan extends { readonly next: D }, S>(module: KeelModule<D, Plan, S>): KeelModule<D, Plan, S> {
	return { ...module, syncProtocol: SYNC_PROTOCOL };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const fn = (o: Record<string, unknown>, ...names: string[]) => names.every((n) => typeof o[n] === 'function');
const str = (o: Record<string, unknown>, ...names: string[]) => names.every((n) => typeof o[n] === 'string' && o[n] !== '');

/**
 * Keel's desktop app: the loaded module's default export as a `KeelModule`, or why it isn't one
 * (e.g. a newer shape: Keel needs an update).
 */
export function checkKeelModule(value: unknown): KeelModule | string {
	if (!isObject(value)) return 'It has no module.';
	const version = value['keelModule'];
	if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return 'It isn’t a Keel module.';
	if (version > KEEL_MODULE_VERSION) return 'It was built for a newer Keel: update Keel.';
	const protocol = value['syncProtocol'] ?? 1;
	if (typeof protocol !== 'number') return 'Its sync protocol isn’t a number.';
	if (protocol > SYNC_PROTOCOL) return 'It syncs with a newer protocol: update Keel.';
	if (protocol < SYNC_PROTOCOL) return 'It syncs with an older protocol: update the app on this PC.';
	const { workspace: w, files: f, sync: s } = value;
	if (!isObject(w) || !isObject(w['format']) || !isObject(w['storage']) || !fn(w, 'hash') || !str(w, 'basePrefix', 'channel', 'defaultFileName')) return 'Its workspace options are incomplete.';
	const format = w['format'];
	if (!isObject(format['empty']) || !fn(format, 'parse', 'serialize', 'isNewer', 'planImport', 'isEmpty') || (format['cleared'] !== undefined && !fn(format, 'cleared'))) return 'Its data format is incomplete.';
	const storage = w['storage'];
	const storageOk =
		storage['layout'] === 'single'
			? str(storage, 'key')
			: storage['layout'] === 'records' && str(storage, 'headKey', 'headTextField', 'recordPrefix', 'beforeImportKey') && fn(storage, 'records', 'recordText', 'textWithoutRecords', 'textWithRecords', 'isCurrentFormat');
	if (!storageOk) return 'Its storage options are incomplete.';
	if (value['describe'] !== undefined && typeof value['describe'] !== 'function') return 'Its describe isn’t a function.';
	if (!isObject(f) || !str(f, 'fileTypeName', 'backupFileName')) return 'Its file names are missing.';
	if (!isObject(s) || !isObject(s['format']) || !isObject(s['names']) || !fn(s['format'], 'parse', 'serialize', 'merge', 'summarize', 'total') || !['number', 'string'].includes(typeof s['format']['version'])) return 'Its sync options are incomplete.';
	if (!str(s['names'], 'appName', 'codePrefix', 'channelLabel', 'storageKey', 'lockName', 'lastSyncedKey')) return 'Its sync names are incomplete.';
	return value as unknown as KeelModule;
}
