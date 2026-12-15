<!--
	The devices × apps grid: a column per app (scrolls sideways), a row per device (sorted by name)
	with one shared scroll; opening a device opens its settings in every column, each row as high as
	its tallest cell. Below: per app, the copies not on a device yet (opened one by one, with
	"Assign to…").
-->
<script lang="ts">
	import { errorMessage } from 'keel/ui';
	import { backUpAllTo, installApp, renameDevice, type Context } from './actions';
	import { chooseFolder, joinPath } from './dialogs';
	import CopySettings from './CopySettings.svelte';
	import { placeText, profileText, type Copy, type Grid, type Row } from './model';
	import type { PhysicalDevice } from './store.svelte';

	let { grid, ctx, thisPcId }: { grid: Grid; ctx: Context; thisPcId: string | null } = $props();

	/** Opened devices (by id) and unassigned copies (by key) */
	let open = $state<Record<string, boolean>>({});
	let failures = $state<Record<string, string>>({});
	/** The apps being installed, by `<device>/<identifier>` */
	let installing = $state<Record<string, boolean>>({});

	async function install(row: Row, identifier: string) {
		const key = `${row.device.id}/${identifier}`;
		installing = { ...installing, [key]: true };
		const { [key]: _, ...rest } = failures;
		failures = rest;
		try {
			await installApp(ctx, row, identifier);
		} catch (e) {
			failures = { ...failures, [key]: errorMessage(e) };
		} finally {
			const { [key]: __, ...others } = installing;
			installing = others;
		}
	}
	let names = $state<Record<string, string>>({});
	/** The device whose removal waits for a second click */
	let confirming = $state<string | null>(null);
	/** Assigning: the chosen device by copy key ('' none, 'new' a new one) and the new device's name */
	let assignTo = $state<Record<string, string>>({});
	let newName = $state<Record<string, string>>({});

	const toggle = (id: string) => (open = { ...open, [id]: !open[id] });
	const fail = (id: string, e: unknown) => (failures = { ...failures, [id]: errorMessage(e) });
	const clear = (id: string) => {
		const { [id]: _, ...rest } = failures;
		failures = rest;
	};

	async function rename(device: PhysicalDevice, copies: readonly Copy[]) {
		clear(device.id);
		const name = (names[device.id] ?? device.name).trim();
		try {
			const waiting = await renameDevice(ctx, device, copies, name, thisPcId);
			if (waiting.length) failures = { ...failures, [device.id]: `Renamed where it could be. ${waiting.map((c) => columnName(c.identifier)).join(', ')} will be renamed once ${waiting.length === 1 ? 'it' : 'they'} can be changed.` };
		} catch (e) {
			fail(device.id, e);
		}
		await ctx.reload();
	}

	/** This PC's apps backed up into one folder (each its own file) */
	async function backUpAll(cells: Readonly<Record<string, Copy>>) {
		clear('backup-all');
		try {
			const folder = await chooseFolder('Back up all apps to');
			if (!folder) return;
			const copies = Object.values(cells).map((copy) => ({ copy, appName: columnName(copy.identifier) }));
			const skipped = await backUpAllTo(ctx, copies, folder, joinPath);
			if (skipped.length) failures = { ...failures, 'backup-all': `Not changed: ${skipped.join(' ')}` };
		} catch (e) {
			fail('backup-all', e);
		}
		await ctx.reload();
	}

	function removeDevice(device: PhysicalDevice) {
		if (confirming !== device.id) return void (confirming = device.id);
		confirming = null;
		ctx.store.removeDevice(device.id);
	}

	function assign(copy: Copy) {
		const choice = assignTo[copy.key] ?? '';
		if (!choice) return;
		if (choice === 'new') {
			const name = (newName[copy.key] ?? copy.name).trim();
			if (!name) return fail(copy.key, new Error('Enter a name.'));
			const id = crypto.randomUUID();
			ctx.store.putDevice({ id, name: name.slice(0, 64), kind: copy.kind });
			ctx.store.assign(copy.key, id);
		} else {
			ctx.store.assign(copy.key, choice);
		}
		assignTo = { ...assignTo, [copy.key]: '' };
	}

	const columnName = (identifier: string) => grid.columns.find((c) => c.identifier === identifier)?.name ?? identifier;
	const pendingFor = (key: string) => ctx.store.pending(key)?.name ?? null;
	const devicesOf = (kind: Copy['kind']) => grid.rows.map((r) => r.device).filter((d) => d.kind === kind);
	const anyUnassigned = $derived(Object.values(grid.unassigned).some((l) => l.length > 0));
</script>

{#snippet summary(copy: Copy, deviceName: string | null)}
	<span class="place" class:live={copy.locked === ''}>{#if copy.locked === ''}<span class="dot" aria-hidden="true">●</span> {/if}{placeText(copy)}</span>
	{#if deviceName !== null && copy.name !== deviceName}<span class="alias">“{copy.name}”</span>{/if}
	<span class="facts"
		>{profileText(copy)} · {copy.pcs === null ? '?' : copy.pcs.length} PC{copy.pcs?.length === 1 ? '' : 's'}{copy.kind === 'pc'
			? ` · ${copy.phones.length} phone${copy.phones.length === 1 ? '' : 's'}`
			: ''}</span
	>
	{#if copy.newer}<span class="newer" title={copy.newer.to ? `Version ${copy.newer.to}` : undefined}>Update available</span>{/if}
{/snippet}

<div class="grid" style:--apps={grid.columns.length} role="grid" aria-label="Devices and apps">
	<div class="corner head" role="columnheader">Device</div>
	{#each grid.columns as column (column.identifier)}
		<div class="head" role="columnheader">{column.name}</div>
	{/each}

	{#each grid.rows as row (row.device.id)}
		{@const opened = !!open[row.device.id]}
		{@const copies = Object.values(row.cells)}
		<div class="device" class:opened role="rowheader">
			<button type="button" class="toggle" aria-expanded={opened} onclick={() => toggle(row.device.id)}>
				<span class="chevron" aria-hidden="true">{opened ? '▾' : '▸'}</span>
				<span class="dname">{row.device.name}</span>
			</button>
			<span class="status" class:live={row.live}>{row.device.kind === 'phone' ? 'Phone · ' : ''}{row.status}</span>
			{#if opened}
				<form
					class="rename"
					onsubmit={(e) => {
						e.preventDefault();
						void rename(row.device, copies);
					}}
				>
					<input aria-label="Device name" value={names[row.device.id] ?? row.device.name} maxlength="64" oninput={(e) => (names = { ...names, [row.device.id]: e.currentTarget.value })} />
					<button type="submit">Rename</button>
				</form>
				{#if row.device.id === thisPcId}
					<button type="button" onclick={() => void backUpAll(row.cells)}>Back up all to a folder…</button>
					{#if failures['backup-all']}<p class="note small" role="status">{failures['backup-all']}</p>{/if}
				{/if}
				{#if row.device.kind === 'phone'}
					<button type="button" class:danger={confirming === row.device.id} onclick={() => removeDevice(row.device)}>{confirming === row.device.id ? 'Remove for good' : 'Remove device'}</button>
					<p class="muted small">Its apps go back to “Not on a device”.</p>
				{/if}
				{#if failures[row.device.id]}<p class="note small" role="status">{failures[row.device.id]}</p>{/if}
			{/if}
		</div>
		{#each grid.columns as column (column.identifier)}
			{@const copy = row.cells[column.identifier]}
			<div class="cell" class:empty={!copy} class:opened role="gridcell">
				{#if copy}
					<button type="button" class="summary" aria-expanded={opened} onclick={() => toggle(row.device.id)}>{@render summary(copy, row.device.name)}</button>
					{#if opened}<CopySettings {copy} {grid} {ctx} deviceName={row.device.name} pending={pendingFor(copy.key)} appName={column.name} />{/if}
				{:else if row.device.kind === 'pc' && row.installs && (row.here || row.live) && !row.present?.includes(column.identifier)}
					{@const key = `${row.device.id}/${column.identifier}`}
					<button type="button" class="install" disabled={installing[key]} onclick={() => void install(row, column.identifier)}>{installing[key] ? 'Installing…' : 'Install'}</button>
					{#if failures[key]}<p class="error small" role="alert">{failures[key]}</p>{/if}
				{/if}
			</div>
		{/each}
	{/each}

	{#if anyUnassigned}
		<div class="section" role="row">
			<h3>Not on a device</h3>
			<p class="muted small">Apps on a phone don’t know they’re on the same phone: assign each to its device.</p>
		</div>
		<div class="device spacer" role="rowheader"></div>
		{#each grid.columns as column (column.identifier)}
			<div class="stack" role="gridcell">
				{#each grid.unassigned[column.identifier] ?? [] as copy (copy.key)}
					{@const opened = !!open[copy.key]}
					<div class="loose" class:opened>
						<button type="button" class="summary" aria-expanded={opened} onclick={() => toggle(copy.key)}>
							<span class="dname">{copy.name}</span>
							<span class="kind">{copy.kind === 'phone' ? 'Phone' : 'PC'}</span>
							{@render summary(copy, null)}
						</button>
						{#if opened}
							<div class="assign">
								<select aria-label="Assign {copy.name} to" value={assignTo[copy.key] ?? ''} onchange={(e) => (assignTo = { ...assignTo, [copy.key]: e.currentTarget.value })}>
									<option value="">Assign to…</option>
									{#each devicesOf(copy.kind) as d (d.id)}<option value={d.id}>{d.name}</option>{/each}
									<option value="new">New device…</option>
								</select>
								{#if assignTo[copy.key] === 'new'}
									<input aria-label="New device’s name" value={newName[copy.key] ?? copy.name} maxlength="64" oninput={(e) => (newName = { ...newName, [copy.key]: e.currentTarget.value })} />
								{/if}
								<button type="button" disabled={!assignTo[copy.key]} onclick={() => assign(copy)}>Assign</button>
							</div>
							{#if failures[copy.key]}<p class="error small" role="alert">{failures[copy.key]}</p>{/if}
							<CopySettings {copy} {grid} {ctx} deviceName={null} pending={null} appName={column.name} />
						{/if}
					</div>
				{/each}
			</div>
		{/each}
	{/if}
</div>

<style>
	.grid {
		display: grid;
		grid-template-columns: minmax(12rem, 15rem) repeat(var(--apps), minmax(15rem, 1fr));
		align-content: start;
		overflow: auto;
		height: 100%;
		border-top: 1px solid var(--border);
	}
	.head {
		position: sticky;
		top: 0;
		z-index: 2;
		background: var(--bg);
		font-weight: 600;
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid var(--border);
	}
	.corner {
		left: 0;
		z-index: 3;
		color: var(--muted);
		font-weight: 400;
	}
	.device {
		position: sticky;
		left: 0;
		z-index: 1;
		background: var(--bg);
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid var(--border);
		border-right: 1px solid var(--border);
		display: grid;
		gap: 0.35rem;
		align-content: start;
	}
	.cell,
	.stack {
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid var(--border);
		min-width: 0;
	}
	.cell.opened,
	.device.opened {
		background: var(--surface);
	}
	.cell.empty {
		background: repeating-linear-gradient(135deg, transparent 0 8px, color-mix(in srgb, var(--border) 35%, transparent) 8px 9px);
	}
	.toggle,
	.summary {
		all: unset;
		cursor: pointer;
		display: grid;
		gap: 0.15rem;
		width: 100%;
		box-sizing: border-box;
	}
	.toggle {
		grid-template-columns: auto 1fr;
		align-items: baseline;
		gap: 0.4rem;
	}
	.toggle:focus-visible,
	.summary:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.chevron {
		color: var(--muted);
		width: 0.8rem;
	}
	.dname {
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.status,
	.place,
	.facts,
	.kind,
	.alias {
		font-size: 0.85rem;
		color: var(--muted);
	}
	.status.live,
	.place.live {
		color: var(--positive);
	}
	.alias {
		font-style: italic;
	}
	.newer {
		font-size: 0.85rem;
		color: var(--accent);
	}
	.dot {
		font-size: 0.7em;
		vertical-align: 0.1em;
		margin-right: 0.3em;
	}
	.rename,
	.assign {
		display: grid;
		gap: 0.4rem;
		justify-items: start;
	}
	.rename input,
	.assign input,
	.assign select {
		min-width: 0;
		width: 100%;
		box-sizing: border-box;
	}
	.device > button:not(.toggle) {
		justify-self: start;
	}
	.section {
		grid-column: 1 / -1;
		position: sticky;
		left: 0;
		padding: 1.25rem 0.75rem 0.25rem;
		max-width: 40rem;
	}
	.section h3 {
		margin: 0;
		font-size: 1rem;
	}
	.spacer {
		border-bottom: none;
	}
	.stack {
		display: grid;
		gap: 0.5rem;
		align-content: start;
		border-bottom: none;
	}
	.loose {
		border: 1px solid var(--border);
		border-radius: 0.4rem;
		padding: 0.45rem 0.6rem;
		display: grid;
		gap: 0.4rem;
	}
	.loose.opened {
		background: var(--surface);
	}
	p {
		margin: 0;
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
