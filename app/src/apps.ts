/** The installed apps and their devices, from Keel's desktop side (app/src-tauri/src/lib.rs) */
import { invoke } from '@tauri-apps/api/core';

export interface Device {
	readonly id: string;
	readonly name: string;
	/** ms since 1970 */
	readonly pairedAt: number;
}

export interface InstalledApp {
	readonly name: string;
	readonly identifier: string;
	/** closed: its devices can be changed here; running: close it first; unknown: it never ran with a version that tells */
	readonly state: 'closed' | 'running' | 'unknown';
	readonly error: string | null;
	/** This PC's name in that app (null: it never synced) */
	readonly deviceName: string | null;
	readonly phones: readonly Device[];
	readonly pcs: readonly Device[];
}

export const listApps = () => invoke<InstalledApp[]>('keel_apps');

export const forget = (identifier: string, kind: 'phone' | 'pc', id: string) => invoke<void>('keel_forget', { identifier, kind, id });
