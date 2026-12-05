<!--
	The demo of the app shell all apps share (`?shell`): the top bar (AppHeader) with tabs and tools,
	a screen below a tab (PageBar), the empty state, and Settings with the theme (ThemeSetting; the
	choice is applied by followTheme in main.ts).
-->
<script lang="ts">
	import { AppHeader, EmptyState, Modal, OpenSourceLicenses, PageBar, ShortcutHelp, shortcuts, ThemeSetting, type Shortcut } from 'keel/ui';
	import { shellSettings } from './shell.svelte';

	let tab = $state('today');
	let things = $state<string[]>([]);
	let opened = $state<string | null>(null);
	let settingsOpen = $state(false);
	let edits = $state(0);
	let height = $state(0);

	$effect(() => {
		const list: Shortcut[] = [
			{ keys: ['?'], description: 'Keyboard shortcuts', group: 'General', run: () => (shortcuts.helpOpen = true) },
			{ keys: ['Mod+,'], description: 'Settings', group: 'General', run: () => (settingsOpen = true) },
		];
		return shortcuts.add(list);
	});

	function openTab(id: string) {
		opened = null;
		tab = id;
	}
</script>

<svelte:window onkeydown={shortcuts.handle} />

<AppHeader
	title="Keel"
	tabs={[
		{ id: 'today', label: 'Today', keys: 'g t' },
		{ id: 'things', label: 'Things', badge: things.length, badgeLabel: 'things' },
		{ id: 'stats', label: 'Stats', badge: things.length ? `${things.length}+` : '' },
	]}
	current={tab}
	ontab={openTab}
	focus={opened !== null}
	onhelp={() => (shortcuts.helpOpen = true)}
	onsettings={() => (settingsOpen = true)}
	settingsKeys="Mod+,"
	bind:height
>
	{#snippet tools()}<button type="button" onclick={() => edits++}>Edit</button>{/snippet}
</AppHeader>

<main>
	<p class="muted" data-testid="height">Header {height}px, edits {edits}</p>
	{#if opened !== null}
		<PageBar title={opened} onback={() => (opened = null)} />
		<p>About {opened}.</p>
	{:else if tab === 'today'}
		{#if things.length === 0}
			<EmptyState text="No things yet." action="Add a thing" onaction={() => things.push(`Thing ${things.length + 1}`)} />
		{:else}
			<ul>
				{#each things as thing (thing)}<li><button type="button" onclick={() => (opened = thing)}>{thing}</button></li>{/each}
			</ul>
		{/if}
	{:else if tab === 'things'}
		<p>{things.length} things.</p>
	{:else}
		<p>Stats.</p>
	{/if}
</main>

{#if settingsOpen}
	<Modal title="Settings" onclose={() => (settingsOpen = false)}>
		<h3>Appearance</h3>
		<ThemeSetting bind:value={shellSettings.theme} />
		<h3>Data</h3>
		<div class="button-row">
			<button type="button">Import</button>
			<button type="button">Export</button>
			<button type="button">Undo import</button>
			<button type="button" class="danger">Clear data…</button>
		</div>
		<h3>App</h3>
		<div class="button-row"><OpenSourceLicenses /></div>
		<div class="buttons"><div class="main-actions"><button type="button" class="primary" onclick={() => (settingsOpen = false)}>Done</button></div></div>
	</Modal>
{/if}

{#if shortcuts.helpOpen}
	<ShortcutHelp onclose={() => (shortcuts.helpOpen = false)} />
{/if}

<style>
	main {
		max-width: 44rem;
		margin: 0 auto;
		padding: 0 1rem;
	}
	h3 {
		margin: 1rem 0 0.5rem;
		font-size: 1.1rem;
	}
</style>
