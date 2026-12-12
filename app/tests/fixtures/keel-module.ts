// (a copy of the demo's Keel module (demo/src/keel-module.ts), for the same reason as notes.ts)
/**
 * The demo app's Keel module (keel/module), as an app hands Keel's desktop app its merge logic:
 * plain TypeScript, built into `keel-module.js` by `keel/module/vite`. The demo's sync workspace
 * and sync use the same values.
 */
import { defineKeelModule } from 'keel/module';
import type { DataFormat } from 'keel/workspace';
import { hashText } from 'keel/sync/core';
import { cleared, EMPTY, FORMAT_VERSION, isNewer, mergeNotes, parseNotes, planImport, serializeNotes, summarizeNotes, totalNoteChanges, type ImportPlan, type NotesData } from './notes';

/** The data format (the demo's workspaces use it too) */
export const format: DataFormat<NotesData, ImportPlan> = {
	empty: EMPTY,
	parse: parseNotes,
	serialize: serializeNotes,
	isNewer,
	planImport,
	isEmpty: (data) => data.notes.length === 0,
	cleared,
};

export default defineKeelModule({
	keelModule: 1,
	workspace: {
		format,
		storage: { layout: 'single', key: 'keel-demo-sync-workspace-v1' },
		basePrefix: 'keel-demo-sync-base-v1:',
		channel: 'keel-demo-sync-workspace',
		hash: hashText,
		defaultFileName: 'notes.json',
	},
	files: { fileTypeName: 'Demo file', backupFileName: 'keel-demo-backup.json' },
	sync: {
		format: { version: FORMAT_VERSION, parse: parseNotes, serialize: serializeNotes, merge: mergeNotes, summarize: summarizeNotes, total: totalNoteChanges },
		// literal, as an app's are (on devices and on the wire)
		names: {
			appName: 'Demo',
			codePrefix: 'KD1',
			channelLabel: 'keel-demo',
			storageKey: 'keel-demo-sync-v1',
			lockName: 'keel-demo-sync',
			lastSyncedKey: 'keel-demo-last-synced-v1',
		},
	},
	describe: (c) => [c.added && `${c.added} added`, c.changed && `${c.changed} changed`, c.deleted && `${c.deleted} removed`].filter(Boolean).join(', '),
});
