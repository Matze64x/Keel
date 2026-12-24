/**
 * The desktop app's side of `Updates`: the commands of the Rust crate's `keel::updater` (feature
 * `updater`), which checks the app's GitHub releases with Tauri's updater, downloads and verifies
 * the new version, and installs it (now, restarting the app, or when the app exits). Loaded only in
 * the desktop app.
 */
import { errorMessage } from '../ui/errors';

/**
 * How this copy gets new versions: `installed` (by the app's installer: it updates itself),
 * `portable` and `other` (a .deb, a program copied elsewhere, a locally built copy: a check on
 * request only, and the release page), `development` and `unsupported` (no updates).
 */
export type DesktopUpdateMode = 'installed' | 'portable' | 'other' | 'development' | 'unsupported';

export interface DesktopStatus {
	readonly mode: DesktopUpdateMode;
	/** The installed version, e.g. "2026.1130.7" */
	readonly version: string;
	/** Why updates are off (tauri.conf.json's plugins.updater isn't sound), if they are */
	readonly problem: string | null;
	/** The app's name */
	readonly name: string;
	/** It can uninstall itself (its installer put it there) */
	readonly uninstalls: boolean;
}

/** A newer version, as the release's latest.json announces it */
export interface DesktopUpdate {
	/** The release's version, e.g. "2026.1201.8" (what the updater compares) */
	readonly version: string;
	/** What the app shows: the commit's day and hash, as the web app's version (e.g.
	 * "2026-12-01 9cbcd68"); null for a release without one */
	readonly display: string | null;
	readonly notes: string | null;
	/** When it was published (RFC 3339) */
	readonly date: string | null;
	/** The release's page */
	readonly page: string | null;
}

async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	try {
		return await invoke<T>(command, args);
	} catch (e) {
		throw new Error(errorMessage(e));
	}
}

/** Null if the app's Rust side has no updater (built without the feature) */
export const status = (): Promise<DesktopStatus | null> => invoke<DesktopStatus>('updater_status').catch(() => null);
export const check = (): Promise<DesktopUpdate | null> => invoke<DesktopUpdate | null>('updater_check');
export const download = (): Promise<void> => invoke('updater_download');
/** Installs the update and restarts the app into it, `hidden`: in the background (doesn't come back when it works) */
export const install = (hidden = false): Promise<void> => invoke('updater_install', hidden ? { hidden } : {});
export const installOnExit = (enabled: boolean): Promise<void> => invoke('updater_install_on_exit', { enabled });
/** Uninstalls the app (`deleteData`: with its data on this PC) and exits it */
export const uninstall = (deleteData: boolean): Promise<void> => invoke('updater_uninstall', { deleteData });
export const openPage = (): Promise<void> => invoke('updater_open_page');
