<!--
	One app copy's settings (a cell opened in the grid): its data set, its PCs and phones, and
	"Add a PC pairing". Shown always; changeable only while the copy is (Copy.locked says why not).
-->
<script lang="ts">
	import { errorMessage } from 'keel/ui';
	import { addPcPairing, cantRename, removePairing, renameDataset, renameOne, type Context } from './actions';
	import { pairedName, pairingCandidates, type Copy, type Grid } from './model';

	let { copy, grid, ctx, deviceName, pending }: { copy: Copy; grid: Grid; ctx: Context; deviceName: string | null; pending: string | null } = $props();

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

	const locked = $derived(copy.locked !== '' || busy);
	const renameLocked = $derived(cantRename(copy) !== '' || busy);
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
			await addPcPairing(ctx, copy, chosen);
			target = '';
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

	<form
		class="field"
		onsubmit={(e) => {
			e.preventDefault();
			void act(() => renameDataset(ctx, copy, datasetName));
		}}
	>
		<label for="dataset-{copy.key}">Data set</label>
		<input id="dataset-{copy.key}" bind:value={datasetName} maxlength="64" placeholder={copy.dataset ? '' : 'Not known yet'} disabled={renameLocked || !copy.dataset} />
		<button type="submit" disabled={renameLocked || !copy.dataset || datasetName.trim() === '' || datasetName.trim() === copy.dataset?.name}>Rename</button>
	</form>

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
				<option value={c.key}>{pairedName(grid, c.identifier, { id: c.copyId, name: c.name })}</option>
			{/each}
		</select>
		<button type="button" disabled={locked || !target} onclick={add}>Add a PC pairing</button>
	</div>
	{#if !locked && candidates.length === 0}
		<p class="muted small">A PC can be added while its Keel is connected and the app is closed there.</p>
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
