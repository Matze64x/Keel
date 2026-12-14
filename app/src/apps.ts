/** The installed apps and their devices, from Keel's desktop side (app/src-tauri/src/lib.rs) */
import { invoke } from '@tauri-apps/api/core';

export interface Device {
	readonly id: string;
	readonly name: string;
	/** ms since 1970 */
	readonly pairedAt: number;
	/** A PC's key (null: a phone) */
	readonly fingerprint: string | null;
}

export interface InstalledApp {
	readonly name: string;
	readonly identifier: string;
	/** closed: its devices can be changed here; running: close it first; unknown: it never ran with a version that tells */
	readonly state: 'closed' | 'running' | 'unknown';
	readonly error: string | null;
	/** This PC's name in that app (null: it never synced) */
	readonly deviceName: string | null;
	/** This PC's identity in that app (null: it never synced) */
	readonly deviceId: string | null;
	readonly fingerprint: string | null;
	readonly tcpPort: number | null;
	/** What a phone needs to reach that app here (as in its QR code) */
	readonly udpPort: number | null;
	readonly iceUfrag: string | null;
	readonly icePass: string | null;
	readonly phones: readonly Device[];
	readonly pcs: readonly Device[];
	/** Its data set as the app mirrors it in sync.json (null: not yet, or an older version) */
	readonly dataset: Dataset | null;
	/** Every profile's data set, as the app mirrors them (null: not known, a version from before 2026-12-15) */
	readonly profiles: readonly Dataset[] | null;
	/** Keel answers phones in its place right now */
	readonly served: boolean;
	/** Its keel-settings.json (null: none, it isn't on a version that has it) */
	readonly settings: KeelSettingsView | null;
	/** Its keel-update.json: the installed version, and why Keel can't update it (missing or null: it's on a version that doesn't tell) */
	readonly update?: { readonly version: string; readonly problem: string | null } | null;
}

export interface KeelSettingsView {
	readonly updates: 'auto' | 'ask' | null;
	readonly backupPath: string | null;
	/** When the backup file was last written (ms since 1970; null: not yet) */
	readonly backupWrittenAt: number | null;
	/** Keel syncs for the app ("Let Keel sync"; missing from Keel versions before 2026-12-13) */
	readonly keelSyncs?: boolean;
}

export interface Dataset {
	readonly id: string;
	readonly name: string;
	/** ms since 1970 (0: never renamed) */
	readonly renamedAt: number;
}

/** A list of data sets as it comes from another Keel or a phone: the valid ones (null: not a list, not known) */
export function readProfiles(v: unknown): Dataset[] | null {
	if (!Array.isArray(v)) return null;
	const out: Dataset[] = [];
	for (const d of v as (Partial<Dataset> | null)[]) {
		if (!d || typeof d.id !== 'string' || d.id === '' || d.id.length > 64 || typeof d.name !== 'string' || typeof d.renamedAt !== 'number') continue;
		if (out.length < 100 && !out.some((o) => o.id === d.id)) out.push({ id: d.id, name: d.name.slice(0, 64), renamedAt: d.renamedAt });
	}
	return out;
}

export const listApps = () => invoke<InstalledApp[]>('keel_apps');

export const forget = (identifier: string, kind: 'phone' | 'pc', id: string) => invoke<void>('keel_forget', { identifier, kind, id });

/** Pairs a closed app with another PC's copy of it */
export const linkPc = (identifier: string, pc: { id: string; name: string; fingerprint: string; lastAddress: string | null }) => invoke<void>('keel_link_pc', { identifier, pc });

/** Adds a phone to a closed app (another PC's Keel gave it this PC's copy) */
export const linkPhone = (identifier: string, phone: { id: string; name: string; tokenHash: string }) => invoke<void>('keel_link_phone', { identifier, phone });

export interface KnownApp {
	readonly name: string;
	readonly identifier: string;
}

/** Every app Keel knows, in Keel's order */
export const knownApps = () => invoke<KnownApp[]>('keel_known');
