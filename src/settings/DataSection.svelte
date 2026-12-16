<!--
	Settings → Data, the same in every app: the profiles (several data sets, one shown: switch,
	rename the shown one, make one, delete one everywhere, merge one into another; with none, only
	making one), Import, Export,
	Clear data… only for data that can't be read (asked first), and in the desktop app the backup
	file and where the app keeps its data. Undoing an import is UndoImportNotice's banner, not a
	button here.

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
		value = '',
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
		/** What Settings' menu row shows (the profile shown) */
		value?: string;
		onimport: () => void;
		onexport: () => void;
		onclear: () => void;
	} = $props();

	// svelte-ignore state_referenced_locally
	const location = workspace.isDesktop ? dataLocation().catch(() => null) : null;
	let confirmingClear = $state(false);
	/** The profile whose deletion is being asked */
	let confirmingDelete = $state<{ pid: string; name: string | null } | null>(null);
	/** The profile being merged into another (the other is chosen) */
	let merging = $state<{ pid: string; name: string } | null>(null);
	let newName = $state('');
	let creating = $state(false);
	/** A new profile is being made (a second Make would make another) */
	let making = $state(false);
	let profileFailure = $state<string | null>(null);
	const profiles = $derived((void workspace.profilesRevision, workspace.profiles));
	const nameOf = (p: { dataset: { name: string } | null }) => p.dataset?.name ?? 'Not named yet';

	function profileAction(action: () => Promise<void>) {
		profileFailure = null;
		void attempt((text) => (profileFailure = text), action);
	}

	function createProfile(event: SubmitEvent) {
		event.preventDefault();
		const name = newName;
		if (making) return;
		making = true;
		profileAction(async () => {
			try {
				const pid = await workspace.createProfile(name);
				newName = '';
				creating = false;
				await workspace.switchProfile(pid);
			} finally {
				making = false;
			}
		});
	}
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

	/** "Write now": writing, or written a moment ago */
	let writing = $state<'writing' | 'written' | null>(null);
	let writtenTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => () => clearTimeout(writtenTimer));

	function writeBackup() {
		failure = null;
		writing = 'writing';
		clearTimeout(writtenTimer);
		void attempt(
			(text) => ((failure = text), (writing = null)),
			async () => {
				await workspace.backupAll();
				writing = 'written';
				writtenTimer = setTimeout(() => (writing = null), 3000);
			},
		);
	}
</script>

<SettingsSection title="Data" cards {value}>
	<h4 class="group-label">{profiles.length > 1 ? 'Profiles' : 'Profile'}</h4>
	<div class="card">
		{#if workspace.hasProfile}
			<form class="dataset" onsubmit={renameDataset}>
				<label for="dataset-name">Profile</label>
				<input id="dataset-name" type="text" autocomplete="off" maxlength="64" placeholder="Not named yet" disabled={busy} bind:value={datasetName} />
				<button type="submit" disabled={busy || datasetName.trim() === '' || datasetName.trim() === (workspace.dataset?.name ?? '')}>Rename</button>
			</form>
		{/if}
		{#if datasetFailure}<p class="error" role="alert">{datasetFailure}</p>{/if}
		{#if profiles.length > 1}
			<ul class="profiles" aria-label="Profiles">
				{#each profiles as p (p.pid)}
					<li>
						<span class="name">{nameOf(p)}</span>
						<!-- (the buttons wrap as one, under the name, when the row is too narrow) -->
						<span class="actions">
						{#if p.current}
							<span class="tag" class:bad={workspace.showFailed}>{workspace.showFailed ? 'can’t be read' : 'shown'}</span>
						{/if}
						{#if !p.current || workspace.showFailed}
							<!-- (also when the shown one can't be read: another one is the way out) -->
							<button type="button" aria-label={`Show ${nameOf(p)}`} disabled={busy && !loadFailed} onclick={() => profileAction(() => workspace.switchProfile(p.pid))}>Show</button>
						{/if}
						<button type="button" aria-label={`Merge ${nameOf(p)} into…`} disabled={busy || workspace.showFailed} onclick={() => (merging = { pid: p.pid, name: nameOf(p) })}>Merge into…</button>
						<button type="button" class="danger" aria-label={`Delete ${nameOf(p)}…`} disabled={busy && !loadFailed} onclick={() => (confirmingDelete = { pid: p.pid, name: p.dataset?.name ?? null })}>Delete…</button>
						</span>
					</li>
				{/each}
			</ul>
		{/if}
		{#if creating}
			<form class="dataset" onsubmit={createProfile}>
				<label for="new-profile">New profile</label>
				<!-- svelte-ignore a11y_autofocus -->
				<input id="new-profile" type="text" autocomplete="off" maxlength="64" placeholder="Name" autofocus bind:value={newName} />
				<button type="submit" disabled={newName.trim() === '' || making}>Make</button>
				<button type="button" onclick={() => (creating = false)}>Cancel</button>
			</form>
		{/if}
		{#if profileFailure}<p class="error" role="alert">{profileFailure}</p>{/if}
		{#if !creating || profiles.length === 1}
			<div class="button-row">
				{#if !creating}<button type="button" disabled={busy && !loadFailed} onclick={() => (creating = true)}>New profile…</button>{/if}
				{#if profiles.length === 1}<button type="button" class="danger" disabled={busy} onclick={() => (confirmingDelete = { pid: profiles[0]!.pid, name: profiles[0]!.dataset?.name ?? null })}>Delete…</button>{/if}
			</div>
		{/if}
	</div>

	<h4 class="group-label">File</h4>
	<div class="card">
		<div class="button-row">
			<!-- (also with no profile: a file makes its profile) -->
			<button type="button" disabled={busy || workspace.showFailed} title={shortcuts ? displayKeys('Mod+o') : undefined} onclick={onimport}>Import</button>
			<button type="button" disabled={busy || workspace.showFailed || !workspace.hasProfile} title={shortcuts ? displayKeys('Mod+s') : undefined} onclick={onexport}>Export</button>
			<!-- (only data that can't be read: anything else is a profile, deleted everywhere) -->
			{#if loadFailed}<button type="button" class="danger" disabled={syncing} onclick={() => (confirmingClear = true)}>Clear data…</button>{/if}
		</div>
		{#if loadFailed && syncing}<p class="muted small file">To clear the data, turn off sync first.</p>{/if}
	</div>

	{#if workspace.isDesktop}
		<h4 class="group-label">Backup file</h4>
		<div class="card">
			{#if workspace.backupPath}
				<code class="path copyable">{workspace.backupPath}</code>
				<div class="button-row">
					<button type="button" disabled={writing === 'writing'} onclick={writeBackup}>{writing === 'written' ? 'Written' : 'Write now'}</button>
					<button type="button" onclick={chooseBackup}>Change…</button>
					<button type="button" onclick={() => void workspace.setBackupPath(null)}>Turn off</button>
				</div>
			{:else}
				<div class="button-row"><button type="button" onclick={chooseBackup}>Choose…</button></div>
			{/if}
			{#if failure ?? workspace.backupError}<p class="error" role="alert">{failure ?? workspace.backupError}</p>{/if}
		</div>
		<p class="muted note">Updated a few seconds after each change. To restore it, import it.</p>
	{/if}
	{#if location}
		{#await location then where}
			{#if where}
				<p class="muted note where">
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

{#if confirmingDelete}
	{@const target = confirmingDelete}
	<Modal title={target.name === null ? 'Delete this profile?' : `Delete “${target.name}”?`} compact onclose={() => (confirmingDelete = null)}>
		<p class="ask">
			Deletes it on this device and on every device it syncs with{workspace.isDesktop && workspace.backupPath ? '. Its backup file stays' : ''}. Export first to keep a copy.
		</p>
		<div class="buttons">
			<button type="button" onclick={() => (confirmingDelete = null)}>Cancel</button>
			<button
				type="button"
				class="primary danger"
				onclick={() => {
					// (the value now: `target` follows `confirmingDelete`)
					const pid = target.pid;
					confirmingDelete = null;
					profileAction(() => workspace.deleteProfile(pid));
				}}>Delete</button
			>
		</div>
	</Modal>
{/if}

{#if merging}
	{@const source = merging}
	<Modal title="Merge “{source.name}” into…" compact onclose={() => (merging = null)}>
		<p class="ask">Its data is added to the profile you choose, then it’s deleted on every device. This can’t be undone.</p>
		<div class="choices">
			{#each profiles.filter((p) => p.pid !== source.pid) as p (p.pid)}
				<button
					type="button"
					onclick={() => {
						const [from, into] = [source.pid, p.pid];
						merging = null;
						profileAction(() => workspace.mergeProfile(from, into));
					}}>{nameOf(p)}</button
				>
			{/each}
		</div>
		<div class="buttons"><button type="button" onclick={() => (merging = null)}>Cancel</button></div>
	</Modal>
{/if}

<style>
	.group-label {
		margin: 0.25rem 0.25rem -0.4rem;
		font-size: 0.8rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--muted);
	}
	.card {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.6rem;
		padding: 0.9rem 1rem;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 0.75rem;
	}
	.card p {
		margin: 0;
	}
	.note {
		margin: -0.35rem 0.25rem 0;
		font-size: 0.85rem;
	}
	.muted {
		color: var(--muted);
	}
	.small {
		font-size: 0.85rem;
	}
	.error {
		color: var(--negative);
	}
	.profiles {
		list-style: none;
		margin: 0 -1rem;
		padding: 0;
		display: grid;
	}
	.profiles li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 1rem;
		border-top: 1px solid var(--border);
	}
	.profiles li:last-child {
		border-bottom: 1px solid var(--border);
	}
	.profiles .name {
		flex: 1;
		min-width: 6rem;
		overflow-wrap: anywhere;
		font-weight: 500;
	}
	.profiles .actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		margin-left: auto;
	}
	.tag {
		font-size: 0.8rem;
		font-weight: 600;
		padding: 0.1rem 0.55rem;
		border-radius: 999px;
		color: var(--positive);
		background: color-mix(in srgb, var(--positive) 14%, transparent);
	}
	.tag.bad {
		color: var(--negative);
		background: color-mix(in srgb, var(--negative) 14%, transparent);
	}
	.choices {
		display: grid;
		gap: 0.35rem;
	}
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
	.file {
		overflow-wrap: anywhere;
	}
	.path {
		font-size: 0.85rem;
		color: var(--muted);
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
