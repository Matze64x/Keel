/**
 * Settings as a menu (SettingsDialog): its main page lists a button per section; a section opens
 * as a pane of its own. Each SettingsSection draws its button or its pane itself, in its place, so
 * the menu has the sections' order without a list of them.
 */
import { getContext, setContext } from 'svelte';

export interface SettingsMenu {
	/** The open section's title (null: the main page) */
	readonly open: string | null;
	/** `pointer`: opened by a click or tap (the focus moves without a focus ring) */
	show(title: string | null, pointer?: boolean): void;
}

const KEY = Symbol('keel-settings-menu');

export function provideMenu(menu: SettingsMenu): void {
	setContext(KEY, menu);
}

/** The menu a section is in (none: the section is shown as it is, e.g. outside SettingsDialog) */
export function menuOf(): SettingsMenu | undefined {
	return getContext<SettingsMenu | undefined>(KEY);
}
