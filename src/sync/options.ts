import type { SyncStore } from '../workspace/types';
import type { SyncFormat, SyncReport } from './protocol';

/**
 * The app's names for sync. Literal values, as they are on users' devices and on the wire: never
 * change them, and never derive them from one another (a typo silently loses the phone's pairings,
 * or makes the new version unable to pair with an older one).
 */
export interface SyncNames {
	/** The app's name in messages, e.g. 'Discipline' ("Is Discipline running there?") */
	readonly appName: string;
	/** The pairing QR code's first field, e.g. 'DS1' (the desktop side writes it: on the wire) */
	readonly codePrefix: string;
	/** The WebRTC data channel's label, e.g. 'discipline' (negotiated, id 0: kept as the desktop side has it) */
	readonly channelLabel: string;
	/** IndexedDB key (Keel's shared store, src/kv) of this device's id and its pairings, e.g. 'discipline-sync-v1' */
	readonly storageKey: string;
	/** The Web Lock that lets one tab sync, e.g. 'discipline-sync' */
	readonly lockName: string;
	/** localStorage key of when each device last synced, e.g. 'discipline-last-synced-v1' */
	readonly lastSyncedKey: string;
}

/** Refuses empty names (an empty key or prefix would be shared with other apps on the same origin). */
export function checkNames(names: SyncNames): SyncNames {
	for (const [name, value] of Object.entries(names)) {
		if (typeof value !== 'string' || value.trim() === '') throw new Error(`keel/sync: the name ${name} is empty.`);
	}
	return names;
}

/** What sync needs of the app's workspace (keel/workspace's `Workspace` has it) */
export interface SyncWorkspace<D> extends SyncStore<D> {
	/** Calls `listener` after each change of the working copy (`peer`: the device a sync came from); returns the function to stop */
	onChange(listener: (peer: string | null) => void): () => void;
	/** Forgets what was last agreed on with a device (it was unpaired) */
	forgetPeer(peer: string): Promise<void>;
	/** Desktop: writes every profile's backup file now (Keel's desktop app asked, or set the backup path) */
	backupAll?(): Promise<void>;
}

/** The app's side of sync, built once (e.g. in its `lib/sync.ts`) and passed to `createSync` */
export interface SyncOptions<D extends object, S> {
	/** The app's workspace (keel/workspace's `Workspace` subclass): the working copy and the bases */
	readonly workspace: SyncWorkspace<D>;
	/** The app's data format, merge and change summary (the data type comes from the workspace) */
	readonly format: SyncFormat<NoInfer<D>, S>;
	/** The app's names: literal, as on users' devices and on the wire */
	readonly names: SyncNames;
	/** Called after each round that changed something here (e.g. a notice "Synced with …") */
	readonly report: (report: SyncReport<S>) => void;
	/**
	 * The app's Keel settings (keel/settings' `KeelSettings`): a phone's Updates choice is changed by
	 * Keel's desktop app through sync. Without it, Keel can't change it (and says so).
	 */
	readonly settings?: {
		readonly updates: 'auto' | 'ask';
		setUpdates(updates: 'auto' | 'ask'): Promise<void>;
		/** Desktop: the backup file, set by Keel's desktop app while the app runs (2026-12-12) */
		readonly backupPath?: string | null;
		setBackupPath?(path: string | null): Promise<void>;
	};
}
