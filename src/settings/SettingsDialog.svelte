<!--
	The Settings dialog, the same in every app and always in this order: Appearance (the theme, then
	the app's own appearance settings, `appearance`), the app's own sections (`children`, each a
	SettingsSection or DaysSection), Sync (keel/sync's Devices), Data (DataSection), App
	(AppSection), Done. A menu: the main page has a button per section, each opens as a pane with a
	way back (`section`: the one open at first; Escape closes the dialog). Section titles are their
	keys: each must be unique (the app's own mustn't be Appearance, Sync, Data or App). Changes apply
	at once.

	What's in a SettingsSection is styled alike in every app (SettingsSection: its direct children
	`label`, `p`, `.muted`, e.g. `.muted.note` for "On this device only.", and `.error`). A dialog the
	app opens from Settings goes next to `<SettingsDialog>`, not inside a section.
-->
<script lang="ts" generics="D extends object, S">
	import { tick, untrack, type Snippet } from 'svelte';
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
	import { provideMenu } from './menu';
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
		section = null,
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
		/** The app's own sections, between Appearance and Sync */
		children?: Snippet;
		/** The section open when the dialog opens (its title, e.g. "Sync"); default: the main page */
		section?: string | null;
	} = $props();

	// (the section open at first: later changes of the prop don't move the user)
	let open = $state<string | null>(untrack(() => section));
	let content = $state<HTMLElement>();
	/** Opens a section or the main page; the focus goes to the back button, or back to the section's entry */
	async function show(title: string | null) {
		const from = open;
		open = title;
		await tick();
		if (title !== null) content?.querySelector<HTMLElement>('.back')?.focus();
		else [...(content?.querySelectorAll<HTMLElement>('.settings-entry') ?? [])].find((e) => e.dataset['title'] === from)?.focus();
	}
	provideMenu({
		get open() {
			return open;
		},
		show: (title) => void show(title),
	});
</script>

<Modal title="Settings" top {onclose}>
	<div class="settings" class:pane={open !== null} bind:this={content}>
		{#if open !== null}<button type="button" class="back" onclick={() => void show(null)}><span aria-hidden="true">‹</span> Settings</button>{/if}
		<SettingsSection title="Appearance">
			<ThemeSetting bind:value={theme} />
			{@render appearance?.()}
		</SettingsSection>
		{@render children?.()}
		<SettingsSection title="Sync" bare><Devices {sync} {formatDate} /></SettingsSection>
		<DataSection {workspace} {busy} {loadFailed} syncing={sync.enabled && !('viaKeel' in sync && sync.viaKeel)} refills={'viaKeel' in sync && sync.viaKeel} {clears} {shortcuts} {onimport} {onexport} {onclear} />
		<SettingsSection title="App">
			<AppSection {updates} />
		</SettingsSection>
		<div class="buttons"><button type="button" class="primary" onclick={onclose}>Done</button></div>
	</div>
</Modal>

<style>
	.settings {
		display: grid;
		gap: 0.5rem;
	}
	.settings.pane {
		gap: 1rem;
	}
	.back {
		justify-self: start;
		min-height: var(--tap, auto);
	}
	.buttons {
		display: flex;
		justify-content: flex-end;
		gap: 0.5rem;
	}
</style>
