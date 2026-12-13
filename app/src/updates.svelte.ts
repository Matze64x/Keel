/** Keel's updates: from this repository's GitHub releases (keel/updates' desktop side, keel::updater) */
import { Updates } from 'keel/updates';
import { settings } from './settings.svelte';

/** What else must be done before Keel restarts into a new version (e.g. no app being updated) */
let othersDone: () => boolean = () => true;

/** Keel restarts into a downloaded update unseen only while `done` says nothing is going on */
export function restartWhen(done: () => boolean): void {
	othersDone = done;
}

/** Whether Keel's window is hidden (Keel runs in the background, in the tray) */
async function windowHidden(): Promise<boolean> {
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	return !(await getCurrentWindow().isVisible());
}

export const updates = new Updates({
	// (the web app's update policy key; Keel has no web app, but Updates needs one of its own)
	policyKey: 'keel-update-policy-v1',
	isAutomatic: () => settings.updates === 'auto',
	setAutomatic: (auto) => (settings.updates = auto ? 'auto' : 'ask'),
	// (Keel runs hidden for days: it updates itself there too, restarting hidden, between its work)
	background: { mayRestart: async () => othersDone() && (await windowHidden()) },
});
