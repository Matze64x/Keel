/**
 * The demo app's workspace, as an app subclasses Keel's: its data format, keys and names. Two
 * layouts, as the apps have them: 'single' (Discipline, CashGuard) and 'records' (Cogito, Clavile).
 */
import { DesktopFiles } from 'keel/desktop';
import { Workspace, type BackupPathSetting, type DataFormat, type ImportCandidate as KeelImportCandidate, type RecordsLayout, type WorkspaceStorage } from 'keel/workspace';
import { cleared, EMPTY, hashText, isCurrentFormat, isNewer, noteToJson, parseNotes, planImport, serializeNotes, textWithoutNotes, withNotes, type ImportPlan, type NotesData } from './notes';

export type Layout = 'single' | 'records';

export const format: DataFormat<NotesData, ImportPlan> = {
	empty: EMPTY,
	parse: parseNotes,
	serialize: serializeNotes,
	isNewer,
	planImport,
	isEmpty: (data) => data.notes.length === 0,
	cleared,
};

/** The records layout with the given keys */
export function recordsStorage(keys: { headKey: string; headTextField: string; recordPrefix: string; beforeImportKey: string; legacyKey?: string }): RecordsLayout<NotesData> {
	return {
		layout: 'records',
		...keys,
		records: (data) => data.notes,
		recordText: noteToJson,
		textWithoutRecords: textWithoutNotes,
		textWithRecords: withNotes,
		isCurrentFormat,
	};
}

export const storages: Record<Layout, WorkspaceStorage<NotesData>> = {
	single: { layout: 'single', key: 'keel-demo-workspace-v1' },
	records: recordsStorage({
		headKey: 'keel-demo-head-v1',
		headTextField: 'withoutNotes',
		recordPrefix: 'keel-demo-note-v1:',
		beforeImportKey: 'keel-demo-before-import-v1',
		legacyKey: 'keel-demo-old-v1',
	}),
};

export const files = new DesktopFiles({ fileTypeName: 'Demo file', backupFileName: 'keel-demo-backup.json' });

/** The backup setting, kept in localStorage like the apps' settings (and reactive, as theirs are) */
const BACKUP_KEY = 'keel-demo-backup-path';
// (the unit tests import this in Node, without localStorage)
let backupPathValue = $state(typeof localStorage === 'undefined' ? null : localStorage.getItem(BACKUP_KEY));
export const backupPath: BackupPathSetting = {
	get: () => backupPathValue,
	set: (path) => {
		backupPathValue = path;
		if (path) localStorage.setItem(BACKUP_KEY, path);
		else localStorage.removeItem(BACKUP_KEY);
	},
};

export class NotesWorkspace extends Workspace<NotesData, ImportPlan, number> {
	constructor(layout: Layout) {
		super({
			format,
			storage: storages[layout],
			basePrefix: `keel-demo-${layout}-base-v1:`,
			channel: `keel-demo-${layout}-workspace`,
			hash: hashText,
			now: () => Date.now(),
			defaultFileName: 'notes.json',
			files,
			backupPath,
			// (shorter than the apps' 3 s: the tests wait for it)
			backupDelayMs: 1000,
		});
	}
}

export type ImportCandidate = KeelImportCandidate<NotesData, ImportPlan>;
