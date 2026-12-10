/** Keel's updates: from this repository's GitHub releases (keel/updates' desktop side, keel::updater) */
import { Updates } from 'keel/updates';
import { settings } from './settings.svelte';

export const updates = new Updates({
	// (the web app's update policy key; Keel has no web app, but Updates needs one of its own)
	policyKey: 'keel-update-policy-v1',
	isAutomatic: () => settings.updates === 'auto',
	setAutomatic: (auto) => (settings.updates = auto ? 'auto' : 'ask'),
});
