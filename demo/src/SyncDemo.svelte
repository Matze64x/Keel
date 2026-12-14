<!--
	`keel/sync` in the demo app (`?sync`): the header's switch, the notes, and Settings
	(keel/settings' SettingsDialog with an app section, as in the apps). The e2e tests drive the sync through `window.__keelSync`.
-->
<script lang="ts">
	import { errorMessage, Notices, notices, type ThemeChoice } from 'keel/ui';
	import { DaysSection, NoProfile, SettingsDialog, SettingsSection } from 'keel/settings';
	import { SyncManager, SyncSwitch } from 'keel/sync';
	import { Updates } from 'keel/updates';
	import { onMount } from 'svelte';
	import { addNote, deleteNote } from './notes';
	import { keelSettings, names, reportSync, sync, syncFormat, updatesHolder, workspace } from './sync.svelte';
	import { POLICY_KEY } from './policy-key';

	let loadError = $state<string | null>(null);
	let settingsOpen = $state(false);
	let newNote = $state('');
	// (Settings' own state, kept only while the page is open: the apps store theirs)
	let theme = $state<ThemeChoice>('auto');
	let showDates = $state(false);
	let days = $state<{ dayStart: number; weekStart: 1 | 7 }>({ dayStart: 0, weekStart: 1 });
	const updates = new Updates({ policyKey: POLICY_KEY, isAutomatic: () => keelSettings.updates === 'auto', setAutomatic: (auto) => void keelSettings.setUpdates(auto ? 'auto' : 'ask') });
	updatesHolder.setAutomatic = (auto) => updates.setAutomatic(auto);

	// the e2e tests connect devices' managers and reach the fake backends through this
	Object.assign(window, { __keelSync: { workspace, SyncManager, notices, sync, format: syncFormat, names, reportSync } });

	onMount(() => {
		let stop: (() => void) | undefined;
		let stopped = false;
		workspace.start().then(
			async (stopWorkspace) => {
				// syncing starts once the data is loaded
				const stopSync = await sync.start().catch((e: unknown) => {
					notices.error(`Syncing can’t start: ${errorMessage(e)}`);
					return () => {};
				});
				stop = () => {
					stopSync();
					stopWorkspace();
				};
				if (stopped) stop();
			},
			(e: unknown) => (loadError = errorMessage(e)),
		);
		return () => {
			stopped = true;
			stop?.();
		};
	});

	function add(event: SubmitEvent) {
		event.preventDefault();
		const text = newNote.trim();
		if (!text) return;
		newNote = '';
		void workspace.edit('Add note', (d, now) => addNote(d, text, now));
	}
</script>

<header>
	<h1>Sync demo</h1>
	<SyncSwitch {sync} />
	<button type="button" onclick={() => (settingsOpen = true)}>Settings</button>
</header>

<main>
	{#if loadError}<p role="alert">{loadError}</p>{/if}
	{#if workspace.ready && !workspace.hasProfile}
		<NoProfile {workspace} />
	{:else}
	<form onsubmit={add}>
		<input aria-label="New note" bind:value={newNote} />
		<button type="submit">Add</button>
	</form>
	<ul aria-label="Notes">
		{#each [...workspace.data.notes].sort((a, b) => a.edited - b.edited) as note (note.id)}
			<li>
				<span class="text">{note.text}</span>
				<button type="button" aria-label="Delete {note.text}" onclick={() => void workspace.edit('Delete note', (d) => deleteNote(d, note.id))}>Delete</button>
			</li>
		{/each}
	</ul>
	{/if}
</main>

{#if settingsOpen}
	<SettingsDialog
		bind:theme
		{workspace}
		{sync}
		{updates}
		formatDate={(ms) => new Date(ms).toISOString().slice(0, 10)}
		busy={!workspace.ready}
		loadFailed={workspace.unreadable}
		clears="all notes"
		onimport={() => {
			settingsOpen = false;
			notices.info('Import');
		}}
		onexport={() => {
			settingsOpen = false;
			void workspace.exportFile();
		}}
		onclear={() => {
			settingsOpen = false;
			void workspace.clear();
		}}
		onclose={() => (settingsOpen = false)}
	>
		{#snippet appearance()}
			<label class="switch-row"><input type="checkbox" bind:checked={showDates} /> Show dates</label>
		{/snippet}
		<DaysSection
			{...days}
			dayStarts={[0, 30, 60]}
			note="For the demo."
			onchange={async (changes) => {
				if (changes.dayStart === 60) throw new Error('Not today');
				days = { ...days, ...changes };
			}}
		/>
		<SettingsSection title="Notes">
			<p class="muted note">{workspace.data.notes.length} notes.</p>
		</SettingsSection>
	</SettingsDialog>
{/if}

<Notices />

<style>
	header {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.5rem 1rem;
	}
	h1 {
		flex: 1;
		font-size: 1.2rem;
	}
	main {
		padding: 0 1rem;
	}
	ul {
		list-style: none;
		padding: 0;
	}
	li {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.text {
		flex: 1;
	}
</style>
