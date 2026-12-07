<!--
	Settings → Data, the same in every app: Import, Export and Clear data… (asked first; not while
	syncing, which would bring the data back), the file last imported or exported, and in the desktop
	app the backup file and where the app keeps its data. Undoing an import is UndoImportNotice's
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

	function chooseBackup() {
		failure = null;
		void attempt(
			(text) => (failure = text),
			() => workspace.chooseBackupFile(),
		);
	}
</script>

<SettingsSection title="Data">
	<div class="button-row">
		<button type="button" disabled={busy} title={shortcuts ? displayKeys('Mod+o') : undefined} onclick={onimport}>Import</button>
		<button type="button" disabled={busy} title={shortcuts ? displayKeys('Mod+s') : undefined} onclick={onexport}>Export</button>
		<button type="button" class="danger" disabled={(busy && !loadFailed) || syncing} onclick={() => (confirmingClear = true)}>Clear data…</button>
	</div>
	{#if syncing}<p class="muted file">To clear the data, turn off sync first.</p>{/if}
	{#if workspace.fileName}<p class="muted file">Last file: <span class="name">{workspace.fileName}</span></p>{/if}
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
			Deletes {clears} on this device. Other devices keep theirs{workspace.isDesktop && workspace.backupPath ? ', and so does the backup file' : ''}. Export first to keep a copy.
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
