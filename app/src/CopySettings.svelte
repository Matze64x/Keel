<!--
	One app copy's settings, as cards (in a device's row opened on the board, or in the side panel for
	a copy not on a device). Each card has a class by section (s-notice, s-alias, s-profile, s-sync,
	s-updates, s-backup, s-message, s-waiting), so the board can line the same sections up across apps: why it can't be
	changed now (if so), the changes waiting for a phone, its profiles, Sync (Let Keel sync, its PCs and phones, pairing), Updates,
	Backup. Shown always; changeable only while the copy is (Copy.locked says why not).
-->
<script lang="ts">
	import { errorMessage } from 'keel/ui';
	import { addPcPairing, backupFileName, cancelWaiting, cantRename, describeChange, cantSet, cantWrite, changeProfiles, removePairing, renameDataset, renameOne, setBackup, setUpdates, writeBackup, type Context } from './actions';
	import { chooseBackupFile } from './dialogs';
	import { canWait, changeableNow, pairedName, pairingCandidates, seenText, type Copy, type Grid } from './model';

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
	/** Changes can't be made, nor wait for it */
	const locked = $derived((copy.locked !== '' && !canWait(copy)) || busy);
	const renameLocked = $derived(cantRename(copy) !== '' || busy);
	const setWhy = $derived(cantSet(copy, appName));
	const setLocked = $derived(setWhy !== '' || busy);
	const writeWhy = $derived(cantWrite(copy, appName, ctx));
	/** Another PC's backup file is typed (its dialogs are there) */
	// svelte-ignore state_referenced_locally
	let typedPath = $state(copy.backup?.path ?? '');
	const shownPath = $derived(copy.backup?.path ?? '');
	$effect(() => {
		typedPath = shownPath;
	});

	async function changeBackup(): Promise<string | null> {
		if (copy.place.at === 'here') {
			const path = await chooseBackupFile(appName, copy.backup?.path ?? null, backupFileName(appName));
			return path ? setBackup(ctx, copy, appName, path) : null;
		}
		return setBackup(ctx, copy, appName, typedPath.trim());
	}
	const candidates = $derived(pairingCandidates(grid, copy));
	/** The changes waiting for this phone (made by the Keel it next connects to) */
	const waiting = $derived((void ctx.store.data.pendingChanges, ctx.store.waiting(copy.key)));
	const allCopies = $derived([...grid.rows.map((r) => r.cells[copy.identifier]), ...(grid.unassigned[copy.identifier] ?? [])].filter((c): c is Copy => c !== undefined));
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

{#if copy.locked || cantRename(copy) || (setWhy && setWhy !== copy.locked)}
	<div class="notice s-notice" role="note">
		<span class="mark" aria-hidden="true">!</span>
		<div>
			{#if copy.locked}<p>{copy.locked}{#if canWait(copy)}{' '}Changes made here wait until then.{/if}</p>{:else if cantRename(copy)}<p>{cantRename(copy)}</p>{/if}
			{#if setWhy && setWhy !== copy.locked}<p>{setWhy}</p>{/if}
		</div>
	</div>
{/if}

{#if waiting.length > 0}
	<div class="card s-waiting">
		<h3>Waiting for {copy.name}</h3>
		{#each waiting as w (w.id)}
			<div class="card-row">
				<div class="grow">
					<div class="label">{describeChange(w.change, (id) => pairedName(grid, copy.identifier, { id, name: allCopies.find((c) => c.copyId === id)?.name ?? id }))}</div>
					{#if w.error}<div class="sub">Last try: {w.error}</div>{/if}
				</div>
				<button type="button" class="small" disabled={busy} onclick={() => void act(() => cancelWaiting(ctx, copy, w.id, allCopies))}>Cancel</button>
			</div>
		{/each}
		{#if copy.kind === 'phone' && copy.place.at !== 'peer-phone'}<p class="card-note">Made the next time it connects to Keel.</p>{/if}
	</div>
{/if}

{#if deviceName === null}
	<div class="card s-name">
		<h3>Name</h3>
		<form
			class="card-row"
			onsubmit={(e) => {
				e.preventDefault();
				void act(() => renameOne(ctx, copy, copyName.trim()));
			}}
		>
			<input class="grow" aria-label="Name" bind:value={copyName} maxlength="64" disabled={renameLocked} />
			<button type="submit" disabled={renameLocked || copyName.trim() === '' || copyName.trim() === copy.name}>Rename</button>
		</form>
	</div>
{:else if copy.name !== deviceName}
	<p class="aside s-alias">Called “{copy.name}” in {appName}{pending ? `: renamed “${pending}” when it can be` : ''}.</p>
{/if}

<div class="card s-profile">
	<h3>{managesProfiles || (copy.profiles?.length ?? 0) > 1 ? 'Profiles' : 'Profile'}</h3>
	{#if managesProfiles}
		<ul class="rows" aria-label="Profiles">
			{#each copy.profiles ?? [] as profile (profile.id)}
				<li class="card-row">
					{#if renaming?.id === profile.id}
						<form
							class="inline"
							onsubmit={(e) => {
								e.preventDefault();
								const name = renaming!.name.trim();
								void act(async () => {
									await changeProfiles(ctx, copy, { op: 'rename', id: profile.id, name });
									renaming = null;
								});
							}}
						>
							<input class="grow" aria-label="New name of {profile.name}" bind:value={renaming.name} maxlength="64" />
							<button type="submit" class="small" disabled={busy || renaming.name.trim() === '' || renaming.name.trim() === profile.name}>Rename</button>
							<button type="button" class="small" onclick={() => (renaming = null)}>Cancel</button>
						</form>
					{:else if merging?.id === profile.id}
						{@const into = merging.into}
						<div class="grow">
							<div class="label">Merge “{profile.name}” into “{copy.profiles?.find((p) => p.id === into)?.name ?? '?'}”?</div>
							<div class="sub">“{profile.name}” goes on every device.</div>
						</div>
						<button
							type="button"
							class="small primary"
							disabled={busy}
							onclick={() => {
								merging = null;
								void act(() => changeProfiles(ctx, copy, { op: 'merge', id: profile.id, into }));
							}}>Merge</button
						>
						<button type="button" class="small" onclick={() => (merging = null)}>Cancel</button>
					{:else if deleting === profile.id}
						<div class="grow">
							<div class="label">Delete “{profile.name}” everywhere?</div>
						</div>
						<button type="button" class="small danger confirm" disabled={busy} onclick={() => deleteProfile(profile.id)}>Delete</button>
						<button type="button" class="small" onclick={() => (deleting = null)}>Cancel</button>
					{:else}
						<div class="grow">
							<div class="label">{profile.name}</div>
							{#if profile.id === copy.dataset?.id && (copy.profiles?.length ?? 0) > 1}<div class="sub">Shown in {appName}</div>{/if}
						</div>
						<select
							class="more"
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
			class="card-row"
			onsubmit={(e) => {
				e.preventDefault();
				const name = newProfile.trim();
				void act(async () => {
					await changeProfiles(ctx, copy, { op: 'create', name });
					newProfile = '';
				});
			}}
		>
			<input class="grow" aria-label="New profile’s name" placeholder="New profile" bind:value={newProfile} maxlength="64" />
			<button type="submit" disabled={busy || newProfile.trim() === ''}>Make</button>
		</form>
	{:else}
		<form
			class="card-row"
			onsubmit={(e) => {
				e.preventDefault();
				void act(() => renameDataset(ctx, copy, datasetName));
			}}
		>
			<input class="grow" aria-label={(copy.profiles?.length ?? 0) > 1 ? 'Shown profile' : 'Profile'} bind:value={datasetName} maxlength="64" placeholder={copy.dataset ? '' : 'Not known yet'} disabled={renameLocked || !copy.dataset} />
			<button type="submit" disabled={renameLocked || !copy.dataset || datasetName.trim() === '' || datasetName.trim() === copy.dataset?.name}>Rename</button>
		</form>
		{#if (copy.profiles?.length ?? 0) > 1}<p class="card-note">The one shown in {appName}. Also: {copy.profiles!.filter((p) => p.id !== copy.dataset?.id).map((p) => p.name).join(', ')}.</p>{/if}
	{/if}
</div>

<div class="card s-sync">
	<h3>Sync</h3>
	{#if copy.keelSyncs !== undefined && ctx.nets}
		<label class="card-row" title="Keel syncs {appName} on this PC, also while it’s closed (while Connect is on)">
			<div class="grow">
				<div class="label">Let Keel sync</div>
				<div class="sub">Keeps {appName}’s data in sync while it’s closed.</div>
			</div>
			<input
				type="checkbox"
				role="switch"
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
		</label>
	{/if}
	<div class="group-label">PCs</div>
	{#if copy.pcs === null}
		<p class="card-note">Not known yet.</p>
	{:else if copy.pcs.length === 0}
		<p class="card-note">None yet.</p>
	{:else}
		<ul class="rows" aria-label="PCs">
			{#each copy.pcs as pc (pc.id)}
				<li class="card-row">
					<span class="grow label">{pairedName(grid, copy.identifier, pc)}</span>
					<button type="button" class="small danger" class:confirm={confirming === `pc/${pc.id}`} disabled={locked} onclick={() => remove('pc', pc.id)}>{confirming === `pc/${pc.id}` ? 'Remove for good' : 'Remove'}</button>
				</li>
			{/each}
		</ul>
	{/if}
	<div class="card-row">
		<select class="grow" aria-label="PC to pair with" bind:value={target} disabled={locked || candidates.length === 0}>
			<option value="">{candidates.length ? 'Pair with a PC…' : 'No PC to pair with now'}</option>
			{#each candidates as c (c.key)}
				<option value={c.key}>{pairedName(grid, c.identifier, { id: c.copyId, name: c.name })}{changeableNow(c) ? '' : ' (asks there)'}</option>
			{/each}
		</select>
		<button type="button" disabled={locked || !target} onclick={add}>Pair</button>
	</div>
	{#if !locked && candidates.length === 0}<p class="card-note">A PC can be paired once Keel has seen it (open Keel there once).</p>{/if}
	{#if copy.kind === 'pc'}
		<div class="group-label">Phones</div>
		{#if copy.phones.length === 0 && !pairingCode}<p class="card-note">None yet.</p>{/if}
		{#if copy.phones.length > 0}
			<ul class="rows" aria-label="Phones">
				{#each copy.phones as phone (phone.id)}
					<li class="card-row">
						<span class="grow label">{pairedName(grid, copy.identifier, phone)}</span>
						<button type="button" class="small danger" class:confirm={confirming === `phone/${phone.id}`} disabled={locked} onclick={() => remove('phone', phone.id)}
							>{confirming === `phone/${phone.id}` ? 'Remove for good' : 'Remove'}</button
						>
					</li>
				{/each}
			</ul>
		{/if}
		{#if pairingCode}
			<div class="pairing" role="group" aria-label="Pairing code">
				<!-- (Keel's own SVG of the QR code, made from the app's pairing payload) -->
				<div class="qr">{@html pairingCode.svg}</div>
				<p class="sub">Scan this in {appName} on the phone.</p>
				<button type="button" class="small" onclick={() => void ctx.nets?.stopPairing(copy.identifier)}>Cancel</button>
			</div>
		{:else if canPairPhone}
			<div class="card-row"><button type="button" class="link" disabled={busy} onclick={() => void act(() => ctx.nets!.startPairing(copy.identifier))}>+ Pair a phone</button></div>
		{/if}
	{/if}
</div>

<div class="card s-updates">
	<h3>Updates</h3>
	<div class="card-row">
		<div class="grow">
			{#if installedHere?.update}
				<div class="label" title={installedHere.update.problem ?? undefined}>{installedHere.update.version || 'Version not known'}</div>
				{#if foundUpdate || copy.newer}<div class="sub">{foundUpdate ? `${foundUpdate.display ?? foundUpdate.version} is out` : 'An update is out'}</div>{/if}
			{:else if installedHere}
				<div class="sub">Start {appName} once so Keel can update it.</div>
			{:else if copy.newer}
				<div class="label">Update available</div>
				{#if copy.newer.to}<div class="sub">{copy.newer.to}</div>{/if}
			{:else if copy.version}
				<div class="label">{copy.version}</div>
			{:else}
				<div class="sub">How it updates</div>
			{/if}
		</div>
		{#if copy.updates === null}<span class="unknown">Not known</span>{/if}
		<div class="segmented" role="group" aria-label="Updates" hidden={copy.updates === null}>
			{#each [['auto', 'Automatic'], ['ask', 'Manual']] as const as [value, label] (value)}
				<button
					type="button"
					aria-pressed={copy.updates === value}
					class:on={copy.updates === value}
					disabled={setLocked || copy.updates === null}
					onclick={() => copy.updates !== value && void act(() => setUpdates(ctx, copy, appName, value))}>{label}</button
				>
			{/each}
		</div>
	</div>
	{#if foundUpdate && installedHere}
		<div class="card-row">
			<span class="grow sub">{installedHere.state !== 'closed' ? `Close ${appName} to update it.` : ''}</span>
			<button type="button" class="primary" disabled={updating || installedHere.state !== 'closed'} onclick={() => void act(() => ctx.appUpdates!.install(installedHere))}
				>{updating ? 'Updating…' : `Update to ${foundUpdate.display ?? foundUpdate.version}`}</button
			>
		</div>
	{/if}
</div>

{#if copy.kind === 'pc'}
	<div class="card s-backup">
		<h3>Backup</h3>
		<div class="backup-info">
			{#if copy.backup === null}
				<div class="sub">Not known.</div>
			{:else if copy.backup.path === null}
				<div class="label">Off</div>
			{:else}
				<div class="mono path">{copy.backup.path}</div>
				<div class="sub">{copy.backup.writtenAt ? `Last written ${seenText(copy.backup.writtenAt).replace(/^Seen /, '').toLowerCase()}` : 'Not written yet.'}</div>
			{/if}
		</div>
		{#if copy.place.at === 'here' || copy.backup?.path}
			<div class="card-row backup-actions">
				{#if copy.place.at === 'here' && copy.backup?.path}
					<button type="button" class="small" disabled={writeWhy !== '' || busy} title={writeWhy || undefined} onclick={() => void act(() => writeBackup(ctx, copy, appName))}>Write now</button>
				{/if}
				{#if copy.place.at === 'here'}
					<button type="button" class="small" disabled={setLocked || copy.backup === null} onclick={() => void act(changeBackup)}>{copy.backup?.path ? 'Change…' : 'Choose…'}</button>
				{/if}
				{#if copy.backup?.path}<button type="button" class="small" disabled={setLocked} onclick={() => void act(() => setBackup(ctx, copy, appName, null))}>Turn off</button>{/if}
			</div>
		{/if}
		{#if copy.place.at !== 'here' && copy.backup !== null}
			<div class="card-row">
				<input class="grow" aria-label="Backup file on {copy.name}" bind:value={typedPath} placeholder="Path on {copy.name}" disabled={setLocked} />
				<button type="button" disabled={setLocked || !typedPath.trim()} onclick={() => void act(changeBackup)}>Set</button>
			</div>
		{/if}
	</div>
{/if}

{#if busy}<p class="aside s-message" role="status">Changing…</p>{/if}
{#if note}<p class="aside note s-message" role="status">{note}</p>{/if}
{#if failure}<p class="aside error s-message" role="alert">{failure}</p>{/if}

<style>
	p {
		margin: 0;
	}
	.notice {
		display: flex;
		gap: 0.7rem;
		align-items: flex-start;
		padding: 0.7rem 0.9rem;
		border-radius: var(--radius);
		background: color-mix(in srgb, var(--warning) 10%, var(--surface));
		border: 1px solid color-mix(in srgb, var(--warning) 30%, var(--border));
		font-size: 0.875rem;
	}
	.notice .mark {
		flex: none;
		width: 1.2rem;
		height: 1.2rem;
		border-radius: 50%;
		display: grid;
		place-items: center;
		background: var(--warning);
		color: var(--surface);
		font-weight: 700;
		font-size: 0.8rem;
	}
	.notice div {
		display: grid;
		gap: 0.25rem;
	}
	.aside {
		font-size: 0.85rem;
		color: var(--muted);
		padding: 0 0.25rem;
	}
	.group-label {
		padding: 0.6rem 1rem 0.1rem;
		font-size: 0.8rem;
		font-weight: 600;
		color: var(--muted);
		border-top: 1px solid var(--hairline);
	}
	h3 + .group-label {
		border-top: none;
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.rows .card-row:first-child {
		border-top: none;
	}
	.group-label + .rows .card-row:first-child,
	.group-label + .card-row {
		border-top: none;
	}
	.inline {
		display: flex;
		gap: 0.4rem;
		flex: 1;
		min-width: 0;
	}
	.card-row input,
	.card-row select {
		min-width: 0;
	}
	select.more {
		width: auto;
		font-size: 0.85rem;
		padding: 0.2rem 0.4rem;
		min-height: 1.9rem;
	}
	.segmented {
		display: inline-flex;
		align-items: center;
		background: var(--hairline);
		border-radius: 8px;
		padding: 2px;
		flex: none;
	}
	.segmented button {
		border: none;
		box-shadow: none;
		background: transparent;
		min-height: 1.8rem;
		padding: 0.1rem 0.7rem;
		font-size: 0.85rem;
		border-radius: 6px;
	}
	.segmented button.on {
		background: var(--surface);
		box-shadow: var(--shadow);
		font-weight: 600;
	}
	.segmented[hidden] {
		display: none;
	}
	.unknown {
		font-size: 0.85rem;
		color: var(--muted);
	}
	.backup-info {
		display: grid;
		gap: 0.2rem;
		padding: 0.6rem 1rem 0;
	}
	.backup-info .label {
		font-weight: 500;
	}
	.backup-info .sub {
		font-size: 0.8rem;
		color: var(--muted);
	}
	.path {
		overflow-wrap: anywhere;
	}
	.backup-actions {
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.backup-actions button {
		white-space: nowrap;
	}
	.pairing {
		display: grid;
		gap: 0.4rem;
		justify-items: start;
		padding: 0.6rem 1rem 0.9rem;
	}
	.pairing .sub {
		font-size: 0.85rem;
		color: var(--muted);
	}
	.qr {
		background: #fff;
		padding: 0.5rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		line-height: 0;
	}
	.qr :global(svg) {
		width: 12rem;
		height: auto;
	}
	.error {
		color: var(--negative);
	}
	.note {
		color: var(--warning);
	}
</style>
