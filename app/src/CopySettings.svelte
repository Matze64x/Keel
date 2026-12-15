<!--
	One app copy's settings (a cell opened in the grid): its data set, its PCs and phones, and
	"Add a PC pairing". Shown always; changeable only while the copy is (Copy.locked says why not).
-->
<script lang="ts">
	import { errorMessage } from 'keel/ui';
	import { addPcPairing, backupFileName, cantRename, cantSet, changeProfiles, removePairing, renameDataset, renameOne, setBackup, setUpdates, type Context } from './actions';
	import { chooseBackupFile } from './dialogs';
	import { changeableNow, pairedName, pairingCandidates, seenText, type Copy, type Grid } from './model';

	let { copy, grid, ctx, deviceName, pending, appName }: { copy: Copy; grid: Grid; ctx: Context; deviceName: string | null; pending: string | null; appName: string } = $props();

	let busy = $state(false);
	let failure = $state<string | null>(null);
	let note = $state<string | null>(null);
	/** The pairing whose removal waits for a second click */
	let confirming = $state<string | null>(null);
	// svelte-ignore state_referenced_locally
	let datasetName = $state(copy.dataset?.name ?? '');
	// svelte-ignore state_referenced_locally
	let copyName = $state(copy.name);
	let target = $state('');

	// (shown anew when the name changes elsewhere: the values, not the copy, which is new at every
	// refresh and would wipe what's being typed)
	const shownDataset = $derived(copy.dataset?.name ?? '');
	const shownName = $derived(copy.name);
	$effect(() => {
		datasetName = shownDataset;
	});
	$effect(() => {
		copyName = shownName;
	});

	/** This PC's copy: Keel updates it while it's closed */
	const installedHere = $derived(copy.place.at === 'here' ? copy.place.app : null);
	const foundUpdate = $derived(installedHere ? (ctx.appUpdates?.newerFor(installedHere) ?? null) : null);
	const updating = $derived(ctx.appUpdates?.installing.has(copy.identifier) ?? false);
	const locked = $derived(copy.locked !== '' || busy);
	const renameLocked = $derived(cantRename(copy) !== '' || busy);
	const setWhy = $derived(cantSet(copy, appName));
	const setLocked = $derived(setWhy !== '' || busy);
	/** Another PC's backup file is typed (its dialogs are there) */
	// svelte-ignore state_referenced_locally
	let typedPath = $state(copy.backup?.path ?? '');
	const shownPath = $derived(copy.backup?.path ?? '');
	$effect(() => {
		typedPath = shownPath;
	});

	async function changeBackup() {
		if (copy.place.at === 'here') {
			const path = await chooseBackupFile(appName, copy.backup?.path ?? null, backupFileName(appName));
			if (path) await setBackup(ctx, copy, appName, path);
		} else {
			await setBackup(ctx, copy, appName, typedPath.trim());
		}
	}
	const candidates = $derived(pairingCandidates(grid, copy));
	const findCopy = (id: string) => [...grid.rows.map((r) => r.cells[copy.identifier]), ...(grid.unassigned[copy.identifier] ?? [])].find((c) => c?.copyId === id) ?? null;

	async function act(action: () => Promise<string | null | void>) {
		failure = null;
		note = null;
		busy = true;
		try {
			note = (await action()) ?? null;
		} catch (e) {
			failure = errorMessage(e);
		} finally {
			busy = false;
			await ctx.reload();
		}
	}

	/** Profiles are changed here through Keel's stand-in of the app (this PC's or the other PC's Keel) */
	const managesProfiles = $derived(
		copy.profiles !== null &&
			((copy.place.at === 'here' && copy.keelSyncs === true && (ctx.standIns?.running(copy.identifier) ?? false)) || (copy.place.at === 'peer' && copy.place.app.changesProfiles === true)),
	);
	/** The profile whose merge into another waits for a confirmation */
	let merging = $state<{ id: string; into: string } | null>(null);
	/** A phone pairs with this PC's copy through the code Keel shows (Keel syncs for the app here) */
	const canPairPhone = $derived(copy.place.at === 'here' && copy.keelSyncs === true && ctx.nets?.nets[copy.identifier]?.attached === false);
	const pairingCode = $derived(copy.place.at === 'here' ? (ctx.nets?.pairing[copy.identifier] ?? null) : null);
	/** The profile being renamed, and its new name */
	let renaming = $state<{ id: string; name: string } | null>(null);
	let newProfile = $state('');
	/** The profile whose deletion waits for a second click */
	let deleting = $state<string | null>(null);

	function deleteProfile(id: string) {
		deleting = null;
		void act(() => changeProfiles(ctx, copy, { op: 'delete', id }));
	}

	function remove(kind: 'pc' | 'phone', id: string) {
		const key = `${kind}/${id}`;
		if (confirming !== key) return void (confirming = key);
		confirming = null;
		void act(() => removePairing(ctx, copy, kind, id, findCopy(id)));
	}

	function add() {
		const chosen = candidates.find((c) => c.key === target);
		if (!chosen) return;
		void act(async () => {
			const note = await addPcPairing(ctx, copy, chosen);
			target = '';
			return note;
		});
	}
</script>

<div class="settings">
	{#if copy.locked}<p class="where">{copy.locked}</p>{:else if cantRename(copy)}<p class="where">{cantRename(copy)}</p>{/if}

	{#if deviceName === null}
		<form
			class="field"
			onsubmit={(e) => {
				e.preventDefault();
				void act(() => renameOne(ctx, copy, copyName.trim()));
			}}
		>
			<label for="name-{copy.key}">Name</label>
			<input id="name-{copy.key}" bind:value={copyName} maxlength="64" disabled={renameLocked} />
			<button type="submit" disabled={renameLocked || copyName.trim() === '' || copyName.trim() === copy.name}>Rename</button>
		</form>
	{:else if copy.name !== deviceName}
		<p class="muted small">
			Called “{copy.name}” here{pending ? `: renamed “${pending}” when it can be` : ''}.
		</p>
	{/if}

	{#if !managesProfiles}
		<form
			class="field"
			onsubmit={(e) => {
				e.preventDefault();
				void act(() => renameDataset(ctx, copy, datasetName));
			}}
		>
			<label for="dataset-{copy.key}">{(copy.profiles?.length ?? 0) > 1 ? 'Shown profile' : 'Profile'}</label>
			<input id="dataset-{copy.key}" bind:value={datasetName} maxlength="64" placeholder={copy.dataset ? '' : 'Not known yet'} disabled={renameLocked || !copy.dataset} />
			<button type="submit" disabled={renameLocked || !copy.dataset || datasetName.trim() === '' || datasetName.trim() === copy.dataset?.name}>Rename</button>
		</form>
	{/if}

	{#if managesProfiles}
		<div class="field profiles" role="group" aria-label="Profiles">
			<span class="label">Profiles</span>
			<ul class="list">
				{#each copy.profiles ?? [] as profile (profile.id)}
					<li class="profile">
						{#if renaming?.id === profile.id}
							<form
								class="row"
								onsubmit={(e) => {
									e.preventDefault();
									const name = renaming!.name.trim();
									void act(async () => {
										await changeProfiles(ctx, copy, { op: 'rename', id: profile.id, name });
										renaming = null;
									});
								}}
							>
								<input aria-label="New name of {profile.name}" bind:value={renaming.name} maxlength="64" />
								<button type="submit" disabled={busy || renaming.name.trim() === '' || renaming.name.trim() === profile.name}>Rename</button>
								<button type="button" onclick={() => (renaming = null)}>Cancel</button>
							</form>
						{:else if merging?.id === profile.id}
							{@const into = merging.into}
							<span class="name">Merge “{profile.name}” into “{copy.profiles?.find((p) => p.id === into)?.name ?? '?'}”? “{profile.name}” goes everywhere.</span>
							<span class="actions">
								<button
									type="button"
									disabled={busy}
									onclick={() => {
										merging = null;
										void act(() => changeProfiles(ctx, copy, { op: 'merge', id: profile.id, into }));
									}}>Merge</button
								>
								<button type="button" onclick={() => (merging = null)}>Cancel</button>
							</span>
						{:else if deleting === profile.id}
							<span class="name">Delete “{profile.name}” everywhere?</span>
							<span class="actions">
								<button type="button" class="danger" disabled={busy} onclick={() => deleteProfile(profile.id)}>Delete</button>
								<button type="button" onclick={() => (deleting = null)}>Cancel</button>
							</span>
						{:else}
							<span class="name">{profile.name}</span>
							<select
								aria-label="Change {profile.name}"
								disabled={busy}
								value=""
								onchange={(e) => {
									const choice = e.currentTarget.value;
									e.currentTarget.value = '';
									if (choice === 'rename') renaming = { id: profile.id, name: profile.name };
									else if (choice === 'delete') deleting = profile.id;
									else if (choice.startsWith('into:')) merging = { id: profile.id, into: choice.slice(5) };
								}}
							>
								<option value="">Change…</option>
								<option value="rename">Rename</option>
								{#each (copy.profiles ?? []).filter((p) => p.id !== profile.id) as other (other.id)}<option value="into:{other.id}">Merge into “{other.name}”</option>{/each}
								<option value="delete">Delete everywhere…</option>
							</select>
						{/if}
					</li>
				{/each}
			</ul>
			<form
				class="row"
				onsubmit={(e) => {
					e.preventDefault();
					const name = newProfile.trim();
					void act(async () => {
						await changeProfiles(ctx, copy, { op: 'create', name });
						newProfile = '';
					});
				}}
			>
				<input aria-label="New profile’s name" placeholder="New profile" bind:value={newProfile} maxlength="64" />
				<button type="submit" disabled={busy || newProfile.trim() === ''}>Make</button>
			</form>
		</div>
	{/if}

	<div class="field">
		{#if copy.keelSyncs !== undefined && ctx.nets}
			<label class="keel-syncs" title="Keel syncs {appName} on this PC, also while it’s closed (while Connect is on)">
				<input
					type="checkbox"
					checked={copy.keelSyncs}
					disabled={busy}
					onchange={(e) => {
						const on = e.currentTarget.checked;
						void act(async () => {
							await ctx.nets!.setKeelSyncs(copy.identifier, on);
							await ctx.reload();
						});
					}}
				/>
				Let Keel sync
			</label>
		{/if}
		<label for="updates-{copy.key}">Updates</label>
		<select
			id="updates-{copy.key}"
			value={copy.updates ?? ''}
			disabled={setLocked || copy.updates === null}
			onchange={(e) => {
				const select = e.currentTarget;
				const value = select.value as 'auto' | 'ask';
				// (a refused change shows the choice there is again)
				void act(() => setUpdates(ctx, copy, appName, value)).then(() => (select.value = copy.updates ?? ''));
			}}
		>
			{#if copy.updates === null}<option value="">Not known</option>{/if}
			<option value="auto">Automatic</option>
			<option value="ask">Manual</option>
		</select>
	</div>

	{#if installedHere?.update}
		<div class="field">
			<span class="label">Version</span>
			<div class="row">
				<span title={installedHere.update.problem ?? undefined}>{installedHere.update.version || 'Not known'}</span>
				{#if foundUpdate}
					<button
						type="button"
						disabled={updating || installedHere.state !== 'closed'}
						title={installedHere.state !== 'closed' ? `Close ${appName} to update it.` : undefined}
						onclick={() => void act(() => ctx.appUpdates!.install(installedHere))}>{updating ? 'Updating…' : `Update to ${foundUpdate.display ?? foundUpdate.version}`}</button
					>
				{/if}
			</div>
		</div>
	{:else if installedHere}
		<div class="field">
			<span class="label">Version</span>
			<span>Start {appName} once so Keel can update it.</span>
		</div>
	{/if}

	{#if copy.kind === 'pc'}
		<div class="field">
			<span class="label">Backup</span>
			{#if copy.backup === null}
				<p class="muted small">Not known.</p>
			{:else if copy.backup.path === null}
				<p class="muted small">Off.</p>
			{:else}
				<p class="path small">{copy.backup.path}</p>
				<p class="muted small">{copy.backup.writtenAt ? `Last written ${seenText(copy.backup.writtenAt).replace(/^Seen /, '').toLowerCase()}` : 'Written at the app’s next start.'}</p>
			{/if}
			{#if copy.place.at === 'peer' && copy.backup !== null}
				<input aria-label="Backup file on {copy.place.peer.name}" bind:value={typedPath} placeholder="Path on {copy.place.peer.name}" disabled={setLocked} />
			{/if}
			<div class="row">
				<button type="button" disabled={setLocked || copy.backup === null || (copy.place.at === 'peer' && !typedPath.trim())} onclick={() => void act(changeBackup)}
					>{copy.place.at === 'peer' ? 'Set' : copy.backup?.path ? 'Change…' : 'Choose…'}</button
				>
				{#if copy.backup?.path}<button type="button" disabled={setLocked} onclick={() => void act(() => setBackup(ctx, copy, appName, null))}>Turn off</button>{/if}
			</div>
		</div>
	{/if}
	{#if setWhy && setWhy !== copy.locked}<p class="where">{setWhy}</p>{/if}

	<h4>PCs</h4>
	{#if copy.pcs === null}
		<p class="muted small">Not known yet.</p>
	{:else if copy.pcs.length === 0}
		<p class="muted small">None.</p>
	{:else}
		<ul aria-label="PCs">
			{#each copy.pcs as pc (pc.id)}
				<li>
					<span class="name">{pairedName(grid, copy.identifier, pc)}</span>
					<button type="button" class="small" class:danger={confirming === `pc/${pc.id}`} disabled={locked} onclick={() => remove('pc', pc.id)}>{confirming === `pc/${pc.id}` ? 'Remove for good' : 'Remove'}</button>
				</li>
			{/each}
		</ul>
	{/if}
	{#if copy.kind === 'pc'}
		<h4>Phones</h4>
		{#if pairingCode}
			<div class="pairing" role="group" aria-label="Pairing code">
				<!-- (Keel's own SVG of the QR code, made from the app's pairing payload) -->
				<div class="qr">{@html pairingCode.svg}</div>
				<p class="small">Scan this in {appName} on the phone.</p>
				<button type="button" onclick={() => void ctx.nets?.stopPairing(copy.identifier)}>Cancel</button>
			</div>
		{:else if canPairPhone}
			<button type="button" disabled={busy} onclick={() => void act(() => ctx.nets!.startPairing(copy.identifier))}>Pair a phone</button>
		{/if}
		{#if copy.phones.length === 0}
			<p class="muted small">None.</p>
		{:else}
			<ul aria-label="Phones">
				{#each copy.phones as phone (phone.id)}
					<li>
						<span class="name">{pairedName(grid, copy.identifier, phone)}</span>
						<button type="button" class="small" class:danger={confirming === `phone/${phone.id}`} disabled={locked} onclick={() => remove('phone', phone.id)}
							>{confirming === `phone/${phone.id}` ? 'Remove for good' : 'Remove'}</button
						>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}

	<div class="field">
		<select aria-label="PC to pair with" bind:value={target} disabled={locked || candidates.length === 0}>
			<option value="">{candidates.length ? 'Choose a PC…' : 'No PC to pair with now'}</option>
			{#each candidates as c (c.key)}
				<option value={c.key}>{pairedName(grid, c.identifier, { id: c.copyId, name: c.name })}{changeableNow(c) ? '' : ' (asks there)'}</option>
			{/each}
		</select>
		<button type="button" disabled={locked || !target} onclick={add}>Add a PC pairing</button>
	</div>
	{#if !locked && candidates.length === 0}
		<p class="muted small">A PC can be added once Keel has seen it (open Keel there once).</p>
	{/if}

	{#if busy}<p class="muted small" role="status">Changing…</p>{/if}
	{#if note}<p class="note small" role="status">{note}</p>{/if}
	{#if failure}<p class="error small" role="alert">{failure}</p>{/if}
</div>

<style>
	.settings {
		display: grid;
		gap: 0.45rem;
		padding-top: 0.5rem;
		border-top: 1px solid var(--border);
		margin-top: 0.4rem;
	}
	p {
		margin: 0;
	}
	h4 {
		margin: 0.3rem 0 0;
		font-size: 0.9rem;
	}
	.where {
		font-size: 0.85rem;
		color: var(--warning);
	}
	.field {
		display: grid;
		gap: 0.3rem;
		justify-items: start;
	}
	.row {
		display: flex;
		gap: 0.4rem;
		flex-wrap: wrap;
	}
	.path {
		overflow-wrap: anywhere;
		font-family: var(--mono, monospace);
	}
	.field .label,
	.field label {
		font-size: 0.85rem;
		font-weight: 600;
	}
	.field input,
	.field select {
		min-width: 0;
		width: 100%;
		box-sizing: border-box;
	}
	.field .keel-syncs {
		display: flex;
		align-items: center;
		gap: 0.4rem;
	}
	.field .keel-syncs input {
		width: auto;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.25rem;
	}
	li {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.profiles,
	.profiles ul,
	.profiles form {
		width: 100%;
		min-width: 0;
	}
	.profile {
		display: grid;
		gap: 0.2rem;
		justify-items: start;
	}
	.profile .actions {
		display: flex;
		gap: 0.3rem;
		flex-wrap: wrap;
	}
	.profile select {
		width: 100%;
		min-width: 0;
	}
	.profiles .row {
		flex-wrap: nowrap;
	}
	.profiles .row input {
		width: auto;
		flex: 1;
		min-width: 0;
	}
	.pairing {
		display: grid;
		gap: 0.3rem;
		justify-items: start;
	}
	.qr {
		background: #fff;
		padding: 0.4rem;
		border-radius: 0.3rem;
		line-height: 0;
	}
	.qr :global(svg) {
		width: 12rem;
		height: auto;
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
	.note {
		color: var(--warning);
	}
	button.danger {
		border-color: var(--negative);
		color: var(--negative);
	}
</style>
