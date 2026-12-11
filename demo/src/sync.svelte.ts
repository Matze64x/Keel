/**
 * The demo app's sync, as an app wires keel/sync: its workspace (hashing with sync's `hashText`, so
 * stored bases are recognized), its format with merge and change summary, and its names.
 */
import { KeelSettings, type KeelSettingValues } from 'keel/settings';
import { createSync } from 'keel/sync';
import { notices } from 'keel/ui';
import { Workspace } from 'keel/workspace';
import keelModule from './keel-module';
import type { ImportPlan, NoteChanges, NotesData } from './notes';
import { backupPath, files } from './workspace.svelte';

const { workspace: options } = keelModule;

export class SyncNotesWorkspace extends Workspace<NotesData, ImportPlan, number> {
	constructor() {
		super({ ...options, now: () => Date.now(), files, backupPath });
	}
}

export const syncFormat = keelModule.sync.format;
export const names = keelModule.sync.names;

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
