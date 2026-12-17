<!--
	The devices × apps board: a column per app (scrolls sideways), a row per device, each cell a
	copy's status in a word and one line under it. A device (or one of its cells) opens below its row,
	one at a time: the device's own settings (name, backup of all apps, removal), then each app's
	copy as cards, the same sections side by side (subgrid). An empty cell of a PC Keel can install on
	offers Install. Below: the copies not on a device yet, each opened in a side panel (with its
	device choice).
-->
<script lang="ts">
	import { errorMessage } from 'keel/ui';
	import { backUpAllTo, installApp, renameDevice, type Context } from './actions';
	import PcAddresses from './PcAddresses.svelte';
	import { chooseFolder, joinPath } from './dialogs';
	import CopySettings from './CopySettings.svelte';
	import Icon from './Icon.svelte';
	import { cellStatus, type Copy, type Grid, type Row } from './model';
	import Panel from './Panel.svelte';
	import type { PhysicalDevice } from './store.svelte';

	// each app's own icon (its favicon.svg), by identifier
	const appIcons: Record<string, string> = Object.fromEntries(
		Object.entries(import.meta.glob<string>('./app-icons/*.svg', { eager: true, query: '?url', import: 'default' })).map(([path, url]) => [path.slice('./app-icons/'.length, -'.svg'.length), url]),
	);

	let { grid, ctx, thisPcId }: { grid: Grid; ctx: Context; thisPcId: string | null } = $props();

	/** The device opened below its row (one at a time) */
	let openDevice = $state<string | null>(null);
	/** The copy not on a device that the side panel shows (by key) */
	let selected = $state<string | null>(null);
	const toggleDevice = (id: string) => (openDevice = openDevice === id ? null : id);
	// (the opened device left the board: closed, so it doesn't open again by itself when it comes back)
	$effect(() => {
		if (openDevice !== null && !grid.rows.some((r) => r.device.id === openDevice)) openDevice = null;
	});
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
			const { skipped, waiting } = await backUpAllTo(ctx, copies, folder, joinPath);
			const said = [skipped.length ? `Not changed: ${skipped.join(' ')}` : '', waiting.length ? `Made once closed: ${waiting.join(', ')}.` : ''].filter(Boolean).join(' ');
			if (said) failures = { ...failures, 'backup-all': said };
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
	/** The copy not on a device that the panel shows, as the grid has it now (gone: the panel closes) */
	const shownCopy = $derived.by(() => {
		const key = selected;
		for (const list of Object.values(grid.unassigned)) for (const copy of list) if (copy.key === key) return copy;
		return null;
	});
	const close = () => (selected = null);
	// (what the panel showed left the unassigned copies (e.g. it was assigned): closed, so it doesn't
	// open again by itself when it comes back)
	$effect(() => {
		if (selected && !shownCopy) selected = null;
	});
</script>

{#snippet status(copy: Copy)}
	{@const st = cellStatus(copy)}
	<span class="line1 tone-{st.tone}"><span class="dot" aria-hidden="true"></span>{st.text}</span>
	<span class="line2">{st.detail}</span>
{/snippet}

{#snippet deviceBadge(kind: 'pc' | 'phone', here: boolean)}
	<span class="badge" class:here><Icon name={kind} /></span>
{/snippet}

<div class="scroller">
	<div class="board card" class:wide={openDevice !== null && grid.rows.some((r) => r.device.id === openDevice)} style:--apps={grid.columns.length} role="grid" aria-label="Devices and apps">
		<div class="head corner" role="columnheader">Device</div>
		{#each grid.columns as column (column.identifier)}
			<div class="head" role="columnheader">
				{#if appIcons[column.identifier]}<img class="app-icon" src={appIcons[column.identifier]} alt="" />{/if}
				<span>{column.name}</span>
			</div>
		{/each}

		{#each grid.rows as row (row.device.id)}
			{@const opened = openDevice === row.device.id}
			<div class="device" class:opened role="rowheader">
				<button type="button" class="device-button" aria-expanded={opened} onclick={() => toggleDevice(row.device.id)}>
					{@render deviceBadge(row.device.kind, !!row.here)}
					<span class="names">
						<span class="dname">{row.device.name}</span>
						<span class="status" class:live={row.live}>{row.device.kind === 'phone' && !row.live ? `Phone · ${row.status}` : row.status}</span>
					</span>
				</button>
			</div>
			{#each grid.columns as column (column.identifier)}
				{@const copy = row.cells[column.identifier]}
				<div class="cell" class:opened role="gridcell">
					{#if copy}
						<button
							type="button"
							class="summary"
							aria-expanded={opened}
							aria-label="{column.name} on {row.device.name}: {cellStatus(copy).text}, {cellStatus(copy).detail}"
							onclick={() => toggleDevice(row.device.id)}>{@render status(copy)}</button
						>
					{:else if row.device.kind === 'pc' && row.installs && (row.here || row.live) && !row.present?.includes(column.identifier)}
						{@const key = `${row.device.id}/${column.identifier}`}
						<button type="button" class="install" aria-label={installing[key] ? `Installing ${column.name} on ${row.device.name}` : `Install ${column.name} on ${row.device.name}`} disabled={installing[key]} onclick={() => void install(row, column.identifier)}
							>{#if installing[key]}Installing…{:else}<Icon name="plus" /> Install{/if}</button
						>
						{#if failures[key]}<p class="error small" role="alert">{failures[key]}</p>{/if}
					{:else}
						<span class="none" aria-hidden="true">—</span>
					{/if}
				</div>
			{/each}
			{#if opened}
				{@const copies = Object.values(row.cells)}
				<div class="expanded" role="row" aria-label="{row.device.name}’s settings">
					<div class="device-col" role="gridcell">
						<div class="card">
							<h3>Name</h3>
							<form
								class="card-row"
								onsubmit={(e) => {
									e.preventDefault();
									void rename(row.device, copies);
								}}
							>
								<input class="grow" aria-label="Device name" value={names[row.device.id] ?? row.device.name} maxlength="64" oninput={(e) => (names = { ...names, [row.device.id]: e.currentTarget.value })} />
								<button type="submit" class="small">Rename</button>
							</form>
							<p class="card-note">Renames it in every app on it (also with the same name: an app called otherwise takes it).</p>
							{#if failures[row.device.id]}<p class="card-note note" role="status">{failures[row.device.id]}</p>{/if}
						</div>
						{#if row.device.id === thisPcId}
							<div class="card">
								<h3>Backup</h3>
								<div class="card-row">
									<div class="grow"><div class="label">All apps to one folder</div><div class="sub">Each app gets its own file there.</div></div>
									<button type="button" class="small" onclick={() => void backUpAll(row.cells)}>Choose…</button>
								</div>
								{#if failures['backup-all']}<p class="card-note note" role="status">{failures['backup-all']}</p>{/if}
							</div>
						{/if}
						{#if row.device.kind === 'pc' && row.device.id !== thisPcId}<PcAddresses store={ctx.store} device={row.device.id} />{/if}
						{#if row.device.kind === 'phone'}
							<div class="card">
								<div class="card-row">
									<div class="grow"><div class="label">Remove device</div><div class="sub">Its apps go back to “Not on a device yet”.</div></div>
									<button type="button" class="small danger" class:confirm={confirming === row.device.id} onclick={() => removeDevice(row.device)}>{confirming === row.device.id ? 'Remove for good' : 'Remove'}</button>
								</div>
							</div>
						{/if}
					</div>
					{#each grid.columns as column (column.identifier)}
						{@const copy = row.cells[column.identifier]}
						<div class="copy-col" role="gridcell" aria-label="{column.name} on {row.device.name}">
							{#if copy}
								<!-- (another copy of the app in this cell: its own settings, nothing carried over) -->
								{#key copy.key}<CopySettings {copy} {grid} {ctx} deviceName={row.device.name} pending={pendingFor(copy.key)} appName={column.name} />{/key}
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		{/each}
	</div>

	{#if anyUnassigned}
		<section class="loose" aria-labelledby="loose-heading">
			<h2 id="loose-heading">Not on a device yet</h2>
			<p class="muted small">An app on a phone doesn’t know which phone it’s on: put each on its device.</p>
			<div class="chips">
				{#each grid.columns as column (column.identifier)}
					{#each grid.unassigned[column.identifier] ?? [] as copy (copy.key)}
						<button type="button" class="chip card" aria-haspopup="dialog" onclick={() => (selected = copy.key)}>
							{@render deviceBadge(copy.kind, false)}
							<span class="names">
								<span class="dname">{column.name} on “{copy.name}”</span>
								<span class="status">{cellStatus(copy).text} · {cellStatus(copy).detail}</span>
							</span>
						</button>
					{/each}
				{/each}
			</div>
		</section>
	{/if}
</div>

{#if shownCopy}
	{@const copy = shownCopy}
	{@const st = cellStatus(copy)}
	{#key copy.key}
		<Panel title={columnName(copy.identifier)} subtitle="“{copy.name}” · not on a device" onclose={close}>
			{#snippet badges()}
				<span class="pill tone-{st.tone}"><span class="dot" aria-hidden="true"></span>{st.text}</span>
				{#if copy.kind === 'phone'}<span class="pill">Phone</span>{/if}
			{/snippet}
			<div class="card">
				<h3>Device</h3>
				<div class="card-row">
					<select class="grow" aria-label="Assign {copy.name} to" value={assignTo[copy.key] ?? ''} onchange={(e) => (assignTo = { ...assignTo, [copy.key]: e.currentTarget.value })}>
						<option value="">Put on a device…</option>
						{#each devicesOf(copy.kind) as d (d.id)}<option value={d.id}>{d.name}</option>{/each}
						<option value="new">New device…</option>
					</select>
					<button type="button" class="primary" disabled={!assignTo[copy.key]} onclick={() => assign(copy)}>Assign</button>
				</div>
				{#if assignTo[copy.key] === 'new'}
					<div class="card-row">
						<input class="grow" aria-label="New device’s name" value={newName[copy.key] ?? copy.name} maxlength="64" oninput={(e) => (newName = { ...newName, [copy.key]: e.currentTarget.value })} />
					</div>
				{/if}
				{#if failures[copy.key]}<p class="card-note error" role="alert">{failures[copy.key]}</p>{/if}
			</div>
			<CopySettings {copy} {grid} {ctx} deviceName={null} pending={null} appName={columnName(copy.identifier)} />
		</Panel>
	{/key}
{/if}

<style>
	.scroller {
		height: 100%;
		overflow: auto;
		/* (the sticky header and device column stick to its edges, not inside this padding) */
		--pad-top: 1rem;
		--pad-side: 1.5rem;
		padding: var(--pad-top) var(--pad-side) 2rem;
	}
	.board {
		display: grid;
		grid-template-columns: minmax(12rem, 14rem) repeat(var(--apps), minmax(11rem, 1fr));
		/* (as wide as the window, at least as the columns' smallest widths: then it scrolls sideways) */
		width: max(100%, calc(14rem + var(--apps) * 11rem));
		/* (clip, not hidden: the sticky header and device column keep working) */
		overflow: clip;
	}
	.head {
		position: sticky;
		/* (flush with the scroller's top, not below its padding: nothing shows above it when scrolled) */
		top: calc(-1 * var(--pad-top));
		display: flex;
		align-items: center;
		gap: 0.5rem;
		z-index: 2;
		padding: 0.7rem 0.9rem;
		background: var(--surface-2);
		border-bottom: 1px solid var(--border);
		font-size: 0.75rem;
		font-weight: 600;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.app-icon {
		width: 1.25rem;
		height: 1.25rem;
		flex: none;
		border-radius: 0.3rem;
	}
	.head span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.corner {
		position: sticky;
		left: calc(-1 * var(--pad-side));
		z-index: 3;
	}
	.device,
	.cell {
		min-height: 4.5rem;
		display: flex;
		align-items: center;
		border-bottom: 1px solid var(--hairline);
		min-width: 0;
	}
	.device {
		position: sticky;
		left: calc(-1 * var(--pad-side));
		z-index: 1;
		background: var(--surface);
		padding: 0.4rem 0.5rem;
	}
	.cell {
		padding: 0.4rem 0.4rem;
		flex-direction: column;
		align-items: stretch;
		justify-content: center;
		gap: 0.2rem;
	}
	.device-button,
	.summary,
	.chip {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		border: 1px solid transparent;
		border-radius: 10px;
	}
	.device-button,
	.chip {
		display: flex;
		align-items: center;
		gap: 0.7rem;
		width: 100%;
		padding: 0.4rem 0.5rem;
	}
	.summary {
		display: grid;
		gap: 0.1rem;
		padding: 0.45rem 0.6rem;
	}
	.device-button:hover,
	.summary:hover,
	.chip:hover {
		background: var(--surface-2);
		border-color: var(--border);
	}
	.device.opened,
	.cell.opened {
		background: var(--surface-2);
		border-bottom-color: transparent;
	}
	/* (an opened device's cards need room: wider columns, the board scrolls sideways) */
	.board.wide {
		grid-template-columns: minmax(14rem, 15rem) repeat(var(--apps), minmax(20rem, 1fr));
		width: max(100%, calc(15rem + var(--apps) * 20rem));
	}
	/* the opened device's settings: a column per app, the same sections in the same rows */
	.expanded {
		grid-column: 1 / -1;
		display: grid;
		grid-template-columns: subgrid;
		grid-template-rows: repeat(7, auto);
		background: var(--surface-2);
		border-bottom: 1px solid var(--border);
		padding: 0.25rem 0 0.75rem;
	}
	.device-col {
		grid-row: 1 / -1;
		position: sticky;
		left: calc(-1 * var(--pad-side));
		z-index: 1;
		background: var(--surface-2);
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		padding: 0 0.5rem 0 0.75rem;
	}
	.copy-col {
		grid-row: 1 / -1;
		display: grid;
		grid-template-rows: subgrid;
		align-content: start;
		padding: 0 0.5rem;
		min-width: 0;
	}
	.copy-col > :global(*) {
		margin-bottom: 0.75rem;
		min-width: 0;
	}
	.copy-col > :global(.s-notice) {
		grid-row: 1;
	}
	.copy-col > :global(.s-alias) {
		grid-row: 2;
	}
	.copy-col > :global(.s-profile) {
		grid-row: 3;
	}
	.copy-col > :global(.s-sync) {
		grid-row: 4;
	}
	.copy-col > :global(.s-updates) {
		grid-row: 5;
	}
	.copy-col > :global(.s-backup) {
		grid-row: 6;
	}
	.copy-col > :global(.s-message) {
		grid-row: 7;
	}
	.device-button:focus-visible,
	.summary:focus-visible,
	.chip:focus-visible {
		outline: 2px solid var(--focus);
		outline-offset: 1px;
	}
	.badge {
		width: 2.1rem;
		height: 2.1rem;
		border-radius: 9px;
		display: grid;
		place-items: center;
		flex: none;
		background: var(--hairline);
		color: var(--muted);
	}
	.badge.here {
		background: var(--accent-soft);
		color: var(--accent);
	}
	.names {
		display: grid;
		min-width: 0;
	}
	.dname {
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.status {
		font-size: 0.8rem;
		color: var(--muted);
	}
	.status.live {
		color: var(--positive);
	}
	.line1 {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		font-weight: 600;
		font-size: 0.9rem;
		color: var(--tone);
	}
	.line1.tone-off {
		color: var(--muted);
	}
	.line2 {
		font-size: 0.8rem;
		color: var(--muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.none {
		color: var(--faint);
		padding-left: 0.6rem;
	}
	.install {
		align-self: flex-start;
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		border: 1px dashed var(--border);
		box-shadow: none;
		background: transparent;
		color: var(--accent);
		font-size: 0.85rem;
		font-weight: 600;
		margin-left: 0.2rem;
	}
	.loose {
		margin-top: 1.5rem;
	}
	.loose h2 {
		margin: 0;
		font-size: 0.75rem;
		font-weight: 600;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.loose > p {
		margin: 0.2rem 0 0.6rem;
	}
	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
	}
	.chip {
		width: auto;
		background: var(--surface);
		border-color: var(--border);
		padding: 0.55rem 0.9rem 0.55rem 0.6rem;
	}
	.card-row select,
	.card-row input {
		min-width: 0;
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
</style>
