<!--
	The Settings dialog, the same in every app and always in this order: Appearance (the theme, then
	the app's own appearance settings, `appearance`), the app's own sections (`children`, each a
	SettingsSection or DaysSection), Sync (keel/sync's Devices), Data (DataSection), App
	(AppSection). A menu: the main page has a row per section (in three groups: Appearance and the
	app's own, Sync and Data, App), each opens as a pane with a way back in the title bar (`section`:
	the one open at first; the × or Escape closes the dialog). Section titles are their
	keys: each must be unique (the app's own mustn't be Appearance, Sync, Data or App). Changes apply
	at once.

	What's in a SettingsSection is styled alike in every app (SettingsSection: its direct children
	`label`, `p`, `.muted`, e.g. `.muted.note` for "On this device only.", and `.error`). A dialog the
	app opens from Settings goes next to `<SettingsDialog>`, not inside a section.
-->
<script lang="ts" generics="D extends object, S">
	import { tick, untrack, type Snippet } from 'svelte';
	import Devices from '../sync/Devices.svelte';
	import { DesktopSync } from '../sync/desktop-sync.svelte';
	import type { PhoneSync } from '../sync/phone-sync.svelte';
	import Modal from '../ui/Modal.svelte';
	import ThemeSetting from '../ui/ThemeSetting.svelte';
	import { THEME_CHOICES, type ThemeChoice } from '../ui/theme.svelte';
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
	/**
	 * Opens a section or the main page; the focus goes to the back button, or back to the section's
	 * entry. Opened by a click or tap (`pointer`): without a focus ring there (some browsers show one
	 * on a focus moved by script) until the keyboard is used.
	 */
	async function show(title: string | null, pointer = false) {
		const from = open;
		open = title;
		await tick();
		const target =
			title !== null
				? content?.closest('dialog')?.querySelector<HTMLElement>('.settings-back')
				: [...(content?.querySelectorAll<HTMLElement>('.settings-entry') ?? [])].find((e) => e.dataset['title'] === from);
		if (!target) return;
		if (pointer) {
			target.dataset['quiet'] = '';
			const loud = () => (delete target.dataset['quiet'], target.removeEventListener('keydown', loud), target.removeEventListener('blur', loud));
			target.addEventListener('keydown', loud);
			target.addEventListener('blur', loud);
		}
		target.focus({ focusVisible: !pointer } as FocusOptions);
	}

	/** What the menu's rows show on the right: the choices made, what's paired, the profile shown */
	const themeValue = $derived(THEME_CHOICES.find((c) => c.value === theme)?.label ?? '');
	const syncValue = $derived.by(() => {
		const desktop = sync instanceof DesktopSync ? sync : null;
		const on = sync.enabled || (desktop?.viaKeel ?? false);
		const count = (n: number, one: string) => (n === 0 ? '' : `${n} ${one}${n === 1 ? '' : 's'}`);
		const parts = desktop ? [count(desktop.phones.length, 'phone'), count(desktop.pcs.length, 'PC')] : [count((sync as PhoneSync<D, S>).pairings.length, 'PC')];
		const paired = parts.filter(Boolean).join(' · ');
		// (what's paired also while it's off: e.g. a PC's switch is off at every start)
		return on ? paired || 'On' : paired ? `Off · ${paired}` : 'Off';
	});
	const dataValue = $derived((void workspace.profilesRevision, workspace.dataset?.name ?? ''));
	const appValue = $derived(updates.available ? 'Update available' : '');
	provideMenu({
		get open() {
			return open;
		},
		show: (title, pointer) => void show(title, pointer),
	});
</script>

{#snippet back()}
	<button type="button" class="settings-back" onclick={(e) => void show(null, e.detail > 0)}><span aria-hidden="true">‹</span> Settings</button>
{/snippet}

<Modal title="Settings" top {onclose} lead={open !== null ? back : undefined} titleHidden={open !== null} style="background: var(--bg)">
	<div class="settings" class:pane={open !== null} bind:this={content}>
		<div class="group">
			<SettingsSection title="Appearance" value={themeValue}>
				<ThemeSetting bind:value={theme} />
				{@render appearance?.()}
			</SettingsSection>
			{@render children?.()}
		</div>
		<div class="group">
			<SettingsSection title="Sync" bare value={syncValue}><Devices {sync} {formatDate} /></SettingsSection>
			<DataSection {workspace} {busy} {loadFailed} syncing={sync.enabled && !('viaKeel' in sync && sync.viaKeel)} refills={'viaKeel' in sync && sync.viaKeel} {clears} {shortcuts} value={dataValue} {onimport} {onexport} {onclear} />
		</div>
		<div class="group">
			<SettingsSection title="App" cards value={appValue}>
				<AppSection {updates} />
			</SettingsSection>
		</div>
	</div>
</Modal>

<style>
	.settings {
		display: grid;
		gap: 1rem;
	}
	/* the main page: each group's rows on one card */
	.settings:not(.pane) .group {
		display: grid;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 0.75rem;
		overflow: hidden;
	}
	.settings.pane .group {
		display: contents;
	}
	.settings-back {
		display: inline-flex;
		align-items: center;
		gap: 0.2rem;
		min-height: var(--tap, 2.5rem);
		padding: 0 0.25rem;
		margin-inline-start: -0.25rem;
		border: none;
		background: none;
		color: var(--accent);
		font-size: 1rem;
	}
	.settings-back span {
		font-size: 1.4rem;
		line-height: 1;
	}
	/* (focused by a click or tap: no ring until the keyboard is used, see show) */
	:global(.settings-back[data-quiet]:focus-visible, .settings-entry[data-quiet]:focus-visible) {
		outline: none;
	}
</style>
