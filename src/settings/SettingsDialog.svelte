<!--
	The Settings dialog, the same in every app and always in this order: Appearance (the theme, then
	the app's own appearance settings, `appearance`), the app's own sections (`children`, each a
	SettingsSection or DaysSection), Devices (keel/sync), Data (DataSection), App (AppSection), Done.
	Changes apply at once.

	What's in a SettingsSection is styled alike in every app (SettingsSection: its direct children
	`label`, `p`, `.muted`, e.g. `.muted.note` for "On this device only.", and `.error`). A dialog the
	app opens from Settings goes next to `<SettingsDialog>`, not inside a section.
-->
<script lang="ts" generics="D extends object, S">
	import type { Snippet } from 'svelte';
	import Devices from '../sync/Devices.svelte';
	import type { DesktopSync } from '../sync/desktop-sync.svelte';
	import type { PhoneSync } from '../sync/phone-sync.svelte';
	import Modal from '../ui/Modal.svelte';
	import ThemeSetting from '../ui/ThemeSetting.svelte';
	import type { ThemeChoice } from '../ui/theme.svelte';
	import type { Updates } from '../updates/updates.svelte';
	import AppSection from './AppSection.svelte';
	import DataSection from './DataSection.svelte';
	import SettingsSection from './SettingsSection.svelte';
	import type { DataWorkspace } from './types';

	let {
		theme = $bindable(),
		workspace,
		sync,
		updates,
		formatDate,
		busy,
		loadFailed,
		clears,
		shortcuts = true,
		onimport,
		onexport,
		onclear,
		onclose,
		appearance,
		children,
	}: {
		/** The theme choice (the app stores it, per device) */
		theme: ThemeChoice;
		/** The app's Workspace (keel/workspace) */
		workspace: DataWorkspace;
		sync: DesktopSync<D, S> | PhoneSync<D, S>;
		updates: Updates;
		/** Devices: a day, for "synced on …" (ms since 1970); default: the browser's date format */
		formatDate?: (ms: number) => string;
		/** The data isn't loaded (yet): no file actions */
		busy: boolean;
		/** The stored data couldn't be read: clearing it is the way out */
		loadFailed: boolean;
		/** What Clear data deletes, for "Deletes … on this device.", e.g. "all habits and entries" */
		clears: string;
		/** Whether the app has the shortcuts Mod+O (import) and Mod+S (export), shown on the buttons; default true */
		shortcuts?: boolean;
		/** Import and export: the app closes the dialog and starts it, right in the click (browsers allow a file chooser or download only then) */
		onimport: () => void;
		onexport: () => void;
		/** Deletes the data on this device, once the user confirmed it here; the app closes the dialog */
		onclear: () => void;
		onclose: () => void;
		/** The app's own settings under Appearance, below the theme (e.g. the date format) */
		appearance?: Snippet;
		/** The app's own sections, between Appearance and Devices */
		children?: Snippet;
	} = $props();
</script>

<Modal title="Settings" {onclose}>
	<div class="settings">
		<SettingsSection title="Appearance">
			<ThemeSetting bind:value={theme} />
			{@render appearance?.()}
		</SettingsSection>
		{@render children?.()}
		<Devices {sync} {formatDate} />
		<DataSection {workspace} {busy} {loadFailed} syncing={sync.enabled} {clears} {shortcuts} {onimport} {onexport} {onclear} />
		<SettingsSection title="App">
			<AppSection {updates} />
		</SettingsSection>
		<div class="buttons"><button type="button" class="primary" onclick={onclose}>Done</button></div>
	</div>
</Modal>

<style>
	.settings {
		display: grid;
		gap: 1rem;
	}
	/* a line between sections */
	.settings > :global(section + section) {
		border-top: 1px solid var(--border);
		padding-top: 1rem;
	}
	.buttons {
		display: flex;
		justify-content: flex-end;
		gap: 0.5rem;
	}
</style>
