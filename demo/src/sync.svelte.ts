/**
 * The demo app's sync, as an app wires keel/sync: its workspace (hashing with sync's `hashText`, so
 * stored bases are recognized), its format with merge and change summary, and its names.
 */
import { KeelSettings, type KeelSettingValues } from 'keel/settings';
import { createSync, hashText, type SyncFormat, type SyncNames } from 'keel/sync';
import { notices } from 'keel/ui';
import { Workspace } from 'keel/workspace';
import { mergeNotes, parseNotes, serializeNotes, summarizeNotes, totalNoteChanges, FORMAT_VERSION, type ImportPlan, type NoteChanges, type NotesData } from './notes';
import { backupPath, files, format as dataFormat } from './workspace.svelte';

export class SyncNotesWorkspace extends Workspace<NotesData, ImportPlan, number> {
	constructor() {
		super({
			format: dataFormat,
			storage: { layout: 'single', key: 'keel-demo-sync-workspace-v1' },
			basePrefix: 'keel-demo-sync-base-v1:',
			channel: 'keel-demo-sync-workspace',
			hash: hashText,
			now: () => Date.now(),
			defaultFileName: 'notes.json',
			files,
			backupPath,
		});
	}
}

export const syncFormat: SyncFormat<NotesData, NoteChanges> = {
	version: FORMAT_VERSION,
	parse: parseNotes,
	serialize: serializeNotes,
	merge: mergeNotes,
	summarize: summarizeNotes,
	total: totalNoteChanges,
};

// literal, as an app's are (on devices and on the wire)
export const names: SyncNames = {
	appName: 'Demo',
	codePrefix: 'KD1',
	channelLabel: 'keel-demo',
	storageKey: 'keel-demo-sync-v1',
	lockName: 'keel-demo-sync',
	lastSyncedKey: 'keel-demo-last-synced-v1',
};

/** "Synced with Desk. Notes: 1 added, 2 changed." */
export function reportSync(report: { peer: { name: string }; changes: NoteChanges }) {
	const c = report.changes;
	const counts = [c.added && `${c.added} added`, c.changed && `${c.changed} changed`, c.deleted && `${c.deleted} removed`].filter(Boolean);
	notices.info(`Synced with ${report.peer.name}. Notes: ${counts.join(', ')}.`);
}

/** Keel's settings, mirrored in the demo's own (localStorage), as an app keeps them in its settings */
const OWN_KEY = 'keel-demo-sync-settings-v1';
function readOwn(): KeelSettingValues {
	try {
		const raw = JSON.parse(localStorage.getItem(OWN_KEY) ?? '{}') as Partial<KeelSettingValues>;
		return { updates: raw.updates === 'ask' ? 'ask' : 'auto', backupPath: typeof raw.backupPath === 'string' ? raw.backupPath : null };
	} catch {
		return { updates: 'auto', backupPath: null };
	}
}
export const keelSettings = new KeelSettings({ own: { get: readOwn, set: (v) => localStorage.setItem(OWN_KEY, JSON.stringify(v)) } });

export const workspace = new SyncNotesWorkspace();
/** (Keel's change of the phone's Updates choice goes through the page's Updates: SyncDemo sets it) */
export const updatesHolder: { setAutomatic(auto: boolean): Promise<void> } = { setAutomatic: (auto) => keelSettings.setUpdates(auto ? 'auto' : 'ask') };
export const sync = createSync({ workspace, format: syncFormat, names, report: reportSync, settings: keelSettings.forSync({ setAutomatic: (auto) => updatesHolder.setAutomatic(auto) }) });
