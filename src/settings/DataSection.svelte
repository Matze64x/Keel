<!--
	Settings → Data, the same in every app: the data set's name (shown when another device's data
	set isn't related to this one), Import, Export and Clear data… (asked first; not while
	the app syncs by its own switch, which would bring the data back), and in the desktop app the backup file and where the
	app keeps its data. Undoing an import is UndoImportNotice's
	banner, not a button here.

	The app does the file actions (`onimport`, `onexport`: they must start right in the click, as
	browsers allow a file chooser or download only then) and the clearing (`onclear`).
-->
<script lang="ts">
	import { dataLocation } from '../desktop/tauri';
	import { attempt } from '../ui/attempt';
	import Modal from '../ui/Modal.svelte';
	import { displayKeys } from '../ui/shortcuts.svelte';
	import SettingsSection from './SettingsSection.svelte';
	import type { DataWorkspace } from './types';


	let {
		workspace,
		busy,
		loadFailed,
		syncing,
		refills = false,
		clears,
		shortcuts,
		onimport,
		onexport,
		onclear,
	}: {
		workspace: DataWorkspace;
		busy: boolean;
		loadFailed: boolean;
		syncing: boolean;
		/** Syncing on that the user can't turn off here (Keel's desktop app syncs for the app): Clear
		 * is allowed, and the other devices' data comes back */
		refills?: boolean;
		clears: string;
		shortcuts: boolean;
		onimport: () => void;
		onexport: () => void;
		onclear: () => void;
	} = $props();

	// svelte-ignore state_referenced_locally
	const location = workspace.isDesktop ? dataLocation().catch(() => null) : null;
	let confirmingClear = $state(false);
	/** Why choosing the backup file failed (shown here: a notice would be behind the dialog) */
	let failure = $state<string | null>(null);

	let datasetName = $state('');
	/** The name last shown: when the data set's name changes (made, or a sync brought another), the field shows it */
	let shownDataset = $state('');
	$effect(() => {
		const current = workspace.dataset?.name ?? '';
		if (current !== shownDataset) datasetName = shownDataset = current;
	});
	let datasetFailure = $state<string | null>(null);

	function renameDataset(event: SubmitEvent) {
		event.preventDefault();
		datasetFailure = null;
		void attempt(
			(text) => (datasetFailure = text),
			() => workspace.renameDataset(datasetName),
		);
	}

	function chooseBackup() {
		failure = null;
		void attempt(
			(text) => (failure = text),
			() => workspace.chooseBackupFile(),
		);
	}
</script>

<SettingsSection title="Data">
	<form class="dataset" onsubmit={renameDataset}>
		<label for="dataset-name">Data set</label>
		<input id="dataset-name" type="text" autocomplete="off" maxlength="64" placeholder="Not named yet" disabled={busy} bind:value={datasetName} />
		<button type="submit" disabled={busy || datasetName.trim() === '' || datasetName.trim() === (workspace.dataset?.name ?? '')}>Rename</button>
	</form>
	{#if datasetFailure}<p class="error" role="alert">{datasetFailure}</p>{/if}
	<div class="button-row">
		<button type="button" disabled={busy} title={shortcuts ? displayKeys('Mod+o') : undefined} onclick={onimport}>Import</button>
		<button type="button" disabled={busy} title={shortcuts ? displayKeys('Mod+s') : undefined} onclick={onexport}>Export</button>
		<button type="button" class="danger" disabled={(busy && !loadFailed) || syncing} onclick={() => (confirmingClear = true)}>Clear data…</button>
	</div>
	{#if syncing}<p class="muted file">To clear the data, turn off sync first.</p>{/if}
	{#if workspace.isDesktop}
		<h4>Backup file</h4>
		{#if workspace.backupPath}
			<code class="path copyable">{workspace.backupPath}</code>
			<div class="row">
				<button type="button" onclick={chooseBackup}>Change…</button>
				<button type="button" onclick={() => void workspace.setBackupPath(null)}>Turn off</button>
			</div>
		{:else}
			<div class="row"><button type="button" onclick={chooseBackup}>Choose…</button></div>
		{/if}
		{#if failure ?? workspace.backupError}<p class="error" role="alert">{failure ?? workspace.backupError}</p>{/if}
		<p class="muted note">Updated a few seconds after each change. To restore it, import it.</p>
	{/if}
	{#if location}
		{#await location then where}
			{#if where}
				<p class="muted where">
					{where.portable ? 'Data folder (portable):' : 'Data folder:'}
					<code class="copyable">{where.path}</code>
				</p>
			{/if}
		{/await}
	{/if}
</SettingsSection>

{#if confirmingClear}
	<Modal title="Clear data?" compact onclose={() => (confirmingClear = false)}>
		<p class="ask">
			Deletes {clears} on this device. Other devices keep theirs{workspace.isDesktop && workspace.backupPath ? ', and so does the backup file' : ''}.{refills ? ' Syncing then brings theirs here.' : ''} Export first to keep a copy.
		</p>
		<div class="buttons">
			<button type="button" onclick={() => (confirmingClear = false)}>Cancel</button>
			<button
				type="button"
				class="primary danger"
				onclick={() => {
					confirmingClear = false;
					onclear();
				}}>Clear data</button
			>
		</div>
	</Modal>
{/if}

<style>
	.dataset {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.dataset input {
		flex: 1;
		min-width: 0;
	}
	.dataset label {
		color: var(--muted);
	}
	h4 {
		margin: 0.5rem 0 0;
		font-size: 1rem;
	}
	.file {
		overflow-wrap: anywhere;
	}
	.row {
		display: flex;
		gap: 0.5rem;
	}
	.path,
	.where code {
		overflow-wrap: anywhere;
	}
	.ask {
		margin: 0;
	}
	.buttons {
		display: flex;
		justify-content: flex-end;
		gap: 0.5rem;
		margin-top: 0.5rem;
	}
</style>
