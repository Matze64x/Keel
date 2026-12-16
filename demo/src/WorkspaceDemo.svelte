<!--
	`keel/workspace` and `keel/desktop` in the demo app (`?workspace=single` or `?workspace=records`):
	what an app's screens, settings dialog and import dialog do with its workspace.
-->
<script lang="ts">
	import { dataLocation, isDesktop } from 'keel/desktop';
	import { errorMessage, Modal, Notices, UndoImportNotice } from 'keel/ui';
	import { DataSection, NoProfile } from 'keel/settings';
	import { onMount } from 'svelte';
	import { addNote, deleteNote, setTitle } from './notes';
	import { NotesWorkspace, type ImportCandidate, type Layout } from './workspace.svelte';

	let { layout }: { layout: Layout } = $props();

	// svelte-ignore state_referenced_locally
	const workspace = new NotesWorkspace(layout);
	let loadError = $state<string | null>(null);
	let message = $state<string | null>(null);
	let failure = $state<string | null>(null);
	let candidate = $state.raw<ImportCandidate | null>(null);
	/** The import's profile name: the one here, or the file's */
	let keepName = $state<'here' | 'file'>('here');
	$effect(() => {
		void candidate;
		keepName = 'here';
	});
	let newNote = $state('');
	let title = $state('');
	let settingsOpen = $state(false);
	let dataFolder = $state('');
	/** A note typed here is added once typing pauses (as an editor saving typing), held back until then */
	let draft = $state('');
	let draftTimer: ReturnType<typeof setTimeout> | undefined;

	function addDraft(): Promise<void> {
		clearTimeout(draftTimer);
		draftTimer = undefined;
		const text = draft.trim();
		draft = '';
		return text ? act(() => workspace.edit(`Add “${text}”`, (d, now) => addNote(d, text, now))) : Promise.resolve();
	}

	onMount(() => {
		let stop: (() => void) | undefined;
		workspace.start().then(
			(s) => {
				stop = s;
				title = workspace.data.title;
			},
			(e: unknown) => (loadError = errorMessage(e)),
		);
		const stopHolding = workspace.holdPending(() => (draftTimer === undefined ? undefined : addDraft()));
		if (isDesktop) void dataLocation().then((l) => (dataFolder = l ? `${l.path}${l.portable ? ' (portable)' : ''}` : ''));
		return () => {
			stopHolding();
			stop?.();
		};
	});

	// another tab's change: a planned import no longer applies (as in the apps)
	$effect(() => {
		void workspace.revision;
		candidate = null;
	});

	async function act(action: () => Promise<unknown>, done?: string) {
		failure = null;
		message = null;
		try {
			await action();
			if (done) message = done;
		} catch (e) {
			failure = errorMessage(e);
		}
	}

	async function choose(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (file) candidate = await workspace.planImportFile(file.name, await file.text());
	}

	const chooseBackup = () => workspace.chooseBackupFile();

	async function clear() {
		const wasUnreadable = workspace.unreadable;
		await workspace.clear();
		// (as the apps: data that couldn't be loaded left the app half started)
		if (wasUnreadable) location.reload();
		else {
			title = workspace.data.title;
			message = 'Cleared the data on this device.';
		}
	}
</script>

<main>
	<h1>Notes ({layout})</h1>
	{#if loadError}
		<p class="error" role="alert">Your data can't be loaded: {loadError}{workspace.unreadable ? ' To start over, clear it.' : ''}</p>
	{/if}
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
	{#if message}<p role="status">{message}</p>{/if}
	{#if workspace.backupError}
		<p class="error" role="alert">
			The backup file couldn't be written: {workspace.backupError}
			<button onclick={() => (workspace.backupError = null)}>Dismiss</button>
		</p>
	{/if}

	{#if workspace.ready && !workspace.hasProfile}
		<NoProfile {workspace} onimport={isDesktop ? () => void act(async () => (candidate = await workspace.chooseImport())) : undefined} />
	{/if}
	{#if workspace.ready && workspace.hasProfile}
		<form onsubmit={(e) => (e.preventDefault(), void act(() => workspace.edit('Set the title', (d) => setTitle(d, title))))}>
			<label>Title <input bind:value={title} /></label>
			<button type="submit">Set title</button>
		</form>
		<form
			onsubmit={(e) => {
				e.preventDefault();
				const text = newNote;
				newNote = '';
				void act(() => workspace.edit(`Add “${text}”`, (d, now) => addNote(d, text, now)));
			}}
		>
			<label>New note <input bind:value={newNote} /></label>
			<button type="submit">Add</button>
		</form>
		<label
			>Draft note <input
				bind:value={draft}
				oninput={() => {
					clearTimeout(draftTimer);
					draftTimer = setTimeout(() => void addDraft(), 400);
				}}
			/></label
		>
		<ul aria-label="Notes">
			{#each workspace.data.notes as note (note.id)}
				<li>
					{note.text}
					<button aria-label="Delete {note.text}" onclick={() => void act(() => workspace.edit(`Delete “${note.text}”`, (d) => deleteNote(d, note.id)))}>×</button>
				</li>
			{/each}
		</ul>
		<p>
			<button disabled={!workspace.undoLabel} onclick={() => void act(() => workspace.undo())}>Undo{workspace.undoLabel ? ` ${workspace.undoLabel}` : ''}</button>
			<button disabled={!workspace.redoLabel} onclick={() => void act(() => workspace.redo())}>Redo{workspace.redoLabel ? ` ${workspace.redoLabel}` : ''}</button>
		</p>
	{/if}

	<section aria-label="File">
		{#if isDesktop}
			<button disabled={!workspace.ready} onclick={() => void act(async () => (candidate = await workspace.chooseImport()))}>Import…</button>
		{:else}
			<label>Import <input type="file" accept=".json,application/json,text/plain" disabled={!workspace.ready} onchange={choose} /></label>
		{/if}
		<button disabled={!workspace.ready} onclick={() => void act(async () => (await workspace.exportFile()) && (message = 'Exported.'))}>Export</button>
		<button disabled={!workspace.ready && !workspace.unreadable} onclick={() => void act(clear)}>Clear data</button>
		<p>Last file: {workspace.fileName ?? 'none'}</p>
		<p>Reloaded: {workspace.revision}</p>
	</section>

	{#if candidate}
		<section aria-label="Import “{candidate.fileName}”">
			{#if candidate.ok}
				{@const plan = candidate.plan}
				{@const into = candidate.profile}
				{#if into}
					<p>{into.pid === null ? `Into a new profile “${into.name}”` : `Merge into “${into.name}”`}</p>
					{#if into.nameInFile}
						<fieldset>
							<legend>Name</legend>
							<label><input type="radio" bind:group={keepName} value="here" /> {into.name}</label>
							<label><input type="radio" bind:group={keepName} value="file" /> {into.nameInFile}</label>
						</fieldset>
					{/if}
				{/if}
				<p>{plan.added + plan.updated === 0 ? 'Nothing new' : `${plan.added} new, ${plan.updated} updated`}</p>
				<button
					onclick={() => {
						const c = candidate;
						const name = keepName;
						candidate = null;
						if (c?.ok) void act(() => workspace.applyImport(c, { name }));
					}}>Apply import</button
				>
			{:else}
				<p class="error">Can't be imported: {candidate.errors.map((e) => `${e.path || 'file'}: ${e.message}`).join('; ')}</p>
			{/if}
			<button onclick={() => (candidate = null)}>Cancel</button>
		</section>
	{/if}

	{#if isDesktop}
		<section aria-label="Backup">
			<p>Backup: {workspace.backupPath ?? 'off'}</p>
			<button onclick={() => void act(chooseBackup)}>Choose backup…</button>
			{#if workspace.backupPath}<button onclick={() => void act(() => workspace.setBackupPath(null))}>Turn off backup</button>{/if}
			<p>Data folder: {dataFolder}</p>
			<button onclick={() => (settingsOpen = true)}>Settings</button>
		</section>
	{/if}
</main>

<!-- (Settings → Data as in the apps, on its own here) -->
{#if settingsOpen}
	<Modal title="Settings" onclose={() => (settingsOpen = false)}>
		<DataSection
			{workspace}
			busy={!workspace.ready}
			loadFailed={workspace.unreadable}
			syncing={false}
			clears="all notes"
			shortcuts={false}
			onimport={() => (settingsOpen = false)}
			onexport={() => (settingsOpen = false)}
			onclear={() => {
				settingsOpen = false;
				void act(clear);
			}}
		/>
	</Modal>
{/if}

<!-- (as in the apps: undoing an import is the banner's, not a button in Settings) -->
<Notices><UndoImportNotice {workspace} /></Notices>

<style>
	main {
		/* (room below the last row for the banner after an import) */
		padding: 0 1rem 6rem;
	}
	.error {
		color: var(--negative);
	}
</style>
