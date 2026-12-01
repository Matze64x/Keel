<!--
	`keel/sync` in the demo app (`?sync`): the header's switch, the notes, and Settings with the
	Devices section, as in the apps. The e2e tests drive the sync through `window.__keelSync`.
-->
<script lang="ts">
	import { errorMessage, Modal, Notices, notices } from 'keel/ui';
	import { log } from 'keel/log';
	import { Devices, SyncManager, SyncSwitch } from 'keel/sync';
	import { onMount } from 'svelte';
	import { addNote, deleteNote } from './notes';
	import { names, reportSync, sync, syncFormat, workspace } from './sync.svelte';

	let loadError = $state<string | null>(null);
	let settingsOpen = $state(false);
	let newNote = $state('');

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

	// as the apps' Settings do: copy() right in the click (Safari allows the clipboard only then), then a notice
	async function copyLog() {
		if (await log.copy()) notices.info('Log copied. Paste it into a message.');
		else notices.error('Can’t copy the log here.');
	}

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
	<button type="button" disabled={sync.enabled} onclick={() => void workspace.clear()}>Clear data</button>
</main>

{#if settingsOpen}
	<Modal title="Settings" onclose={() => (settingsOpen = false)}>
		<Devices {sync} formatDate={(ms) => new Date(ms).toISOString().slice(0, 10)} />
		<p><button type="button" onclick={() => void copyLog()}>Copy log</button></p>
		<div class="buttons"><button type="button" class="primary" onclick={() => (settingsOpen = false)}>Done</button></div>
	</Modal>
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
