<!--
	Settings' Devices section: pairing (a PC shows a QR code, a phone scans it; PCs compare a code),
	the paired devices with whether they're connected, removing one, a PC's details (its addresses:
	priority, keep, remove), requests from new devices and the blocked ones (PCs), this device's name
	and whether sync is on at the start. Turning sync on and off is the header's switch (SyncSwitch).
	Texts name the app (`sync.names.appName`).
-->
<script lang="ts" generics="D extends object, S">
	import { onDestroy, onMount } from 'svelte';
	import { errorMessage } from '../ui/errors';
	import Segmented from '../ui/Segmented.svelte';
	import { addressKind, priorityOf, splitAddress } from './addresses';
	import { DesktopSync, type PairingQr } from './desktop-sync.svelte';
	import { parsePairingCode } from './pairing-code';
	import { addressesOf, type PhoneSync, type SyncStartup } from './phone-sync.svelte';
	import QrScanner from './QrScanner.svelte';

	let {
		sync,
		formatDate = (ms) => new Date(ms).toLocaleDateString(),
	}: {
		sync: DesktopSync<D, S> | PhoneSync<D, S>;
		/** A day, for "synced on …" (ms since 1970); default: the browser's date format */
		formatDate?: (ms: number) => string;
	} = $props();

	const appName = $derived(sync.names.appName);
	const codePrefix = $derived(sync.names.codePrefix);

	const desktop = $derived(sync instanceof DesktopSync ? sync : null);
	const phone = $derived(sync instanceof DesktopSync ? null : sync);
	const connected = $derived(new Set(sync.manager.connections.map((c) => c.peerId)));
	const enabled = $derived(desktop ? desktop.enabled : (phone?.enabled ?? false));

	// "synced 5 min ago": refreshed now and then while the dialog is open
	let now = $state(Date.now());
	const ticker = setInterval(() => (now = Date.now()), 30_000);
	onDestroy(() => clearInterval(ticker));

	function stateOf(id: string): string {
		if (connected.has(id)) return 'connected';
		const last = sync.manager.lastSynced[id];
		if (last === undefined) return 'not connected';
		const minutes = Math.floor((now - last) / 60_000);
		if (minutes < 1) return 'synced just now';
		if (minutes < 60) return `synced ${minutes} min ago`;
		if (minutes < 24 * 60) return `synced ${Math.floor(minutes / 60)} h ago`;
		return `synced on ${formatDate(last)}`;
	}

	const savedName = $derived(desktop ? (desktop.info?.name ?? '') : (phone?.device?.name ?? ''));
	let name = $state('');
	let nameShown = false;
	// fills the field once the name is known (the desktop side may still be starting)
	$effect(() => {
		if (savedName && !nameShown) {
			nameShown = true;
			name = savedName;
		}
	});
	/** Changing devices is only possible in the tab that syncs (phones and browsers) */
	const canChange = $derived(desktop !== null || (phone?.canChange ?? false));
	const problems = $derived(sync.manager.problems);
	const unrelated = $derived(sync.manager.unrelated);
	let message = $state<string | null>(null);
	let failure = $state<string | null>(null);
	/** Counts failed changes: the controls are drawn anew from the saved state (not left as clicked) */
	let failures = $state(0);
	/** The device whose removal waits for a second click */
	let confirming = $state<string | null>(null);

	async function act(action: () => Promise<string | null | void>) {
		failure = null;
		message = null;
		try {
			message = (await action()) ?? null;
		} catch (e) {
			failure = errorMessage(e);
			failures += 1;
		}
	}

	function rename(event: SubmitEvent) {
		event.preventDefault();
		void act(async () => {
			await sync.rename(name);
			return 'Name saved.';
		});
	}

	function remove(id: string, forget: (id: string) => Promise<void> = (id) => sync.forget(id)) {
		if (confirming !== id) return void (confirming = id);
		confirming = null;
		void act(async () => {
			await forget(id);
			return null;
		});
	}

	// ---- PC: pair with another PC
	const unpairedPcs = $derived(desktop ? desktop.found.filter((f) => !desktop.pcs.some((p) => p.id === f.id)) : []);
	const startingWith = $derived(desktop?.pcPairingStarting ?? null);

	function pairPc(id: string) {
		void act(() => desktop!.pairPc(id));
	}

	// other PCs can start pairing with this one while this section is open
	onMount(() => {
		desktop?.setPairingAllowed(true);
		// (a device may have been blocked from the popup meanwhile)
		void desktop?.refreshBlocked().catch(() => undefined);
	});
	onDestroy(() => {
		if (!desktop) return;
		desktop.setPairingAllowed(false);
		// (closing Settings ends a pairing in progress)
		if (desktop.pcPairing || desktop.pcPairingStarting) void desktop.cancelPcPairing();
		desktop.pcPairingResult = null;
	});

	// ---- PC: show a pairing code
	let qr = $state.raw<PairingQr | null>(null);
	let left = $state(0);
	/** The address the shown code holds */
	let qrAddress: string | null = null;
	// a code with an old address would lead nowhere
	$effect(() => {
		const address = desktop?.info?.address ?? null;
		if (qr && address !== qrAddress) {
			hideCode();
			message = address ? 'The network changed: show a new code.' : null;
		}
	});
	let timer: ReturnType<typeof setInterval> | undefined;

	function showCode() {
		void act(async () => {
			qr = await desktop!.startPairing();
			qrAddress = desktop!.info?.address ?? null;
			left = qr.seconds;
			clearInterval(timer);
			timer = setInterval(() => {
				left -= 1;
				if (left <= 0) hideCode();
			}, 1000);
			desktop!.onPaired = (phoneName) => {
				hideCode();
				message = `Paired with ${phoneName}.`;
			};
			return null;
		});
	}

	function hideCode() {
		clearInterval(timer);
		if (qr) void desktop?.stopPairing();
		qr = null;
		if (desktop) desktop.onPaired = null;
	}

	onDestroy(hideCode);

	// ---- phone: scan a PC's code
	let scanning = $state(false);
	let typed = $state('');
	let pairing = $state(false);

	function pairWith(text: string) {
		const code = parsePairingCode(text, codePrefix);
		if (!code) return void (failure = `That’s not a ${appName} pairing code.`);
		scanning = false;
		pairing = true;
		void act(async () => {
			try {
				const pcName = await phone!.pair(code);
				typed = '';
				return `Paired with ${pcName}.`;
			} finally {
				pairing = false;
			}
		});
	}

	// ---- a PC's details: its addresses
	/** The PC whose details are open */
	let open = $state<string | null>(null);

	interface AddressRow {
		readonly address: string;
		readonly kind: 'home' | 'tailscale' | null;
		readonly priority: number | null;
		readonly customPriority: boolean;
		readonly pinned: boolean;
		readonly lastUsed: number;
	}

	function toggle(id: string) {
		open = open === id ? null : id;
		// (where it's connected now changes without an event)
		if (open && desktop) void desktop.refreshPcs();
	}

	function phoneRows(pcId: string): AddressRow[] {
		const pairing = phone?.pairings.find((p) => p.pcId === pcId);
		if (!pairing) return [];
		return addressesOf(pairing).map((a) => {
			const split = splitAddress(a.address);
			return { address: a.address, kind: split ? addressKind(split.ip) : null, priority: priorityOf(a), customPriority: a.priority !== undefined, pinned: a.pinned === true, lastUsed: a.lastUsed };
		});
	}

	function setAddress(pcId: string, row: AddressRow, changes: { priority?: number | null; pinned?: boolean }) {
		const priority = changes.priority !== undefined ? changes.priority : row.customPriority ? row.priority : null;
		const pinned = changes.pinned ?? row.pinned;
		void act(async () => {
			if (desktop) await desktop.setPcAddress(pcId, row.address, priority, pinned);
			else await phone!.setAddress(pcId, row.address, priority ?? undefined, pinned);
		});
	}

	function removeAddress(pcId: string, address: string) {
		void act(async () => {
			if (desktop) await desktop.removePcAddress(pcId, address);
			else await phone!.removeAddress(pcId, address);
		});
	}

	/** The priority field: empty is the default */
	function priorityChanged(pcId: string, row: AddressRow, field: HTMLInputElement) {
		// (a number field reports text it can't read, e.g. "1e", as empty: that's no "default")
		if (field.validity.badInput) {
			failure = 'The priority is a whole number from 0 to 255.';
			failures += 1;
			return;
		}
		const text = field.value;
		const value = text.trim() === '' ? null : Number(text);
		if (value === (row.customPriority ? row.priority : null)) return;
		setAddress(pcId, row, { priority: value });
	}

	// ---- whether sync is on at the start
	const startup = $derived<SyncStartup>(desktop ? (desktop.info?.startup ?? 'off') : (phone?.startup ?? 'off'));

	function setStartup(choice: SyncStartup) {
		void act(async () => {
			if (desktop) await desktop.setStartup(choice);
			else await phone!.setStartup(choice);
		});
	}

	const minutes = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
	const STATUS: Record<string, string> = $derived({
		starting: 'Starting…',
		unpaired: '',
		connecting: 'Connecting…',
		connected: 'Connected.',
		unreachable: `No paired PC reachable. Is ${appName} running on one, and is this device on the same network or on Tailscale?`,
		'other-tab': 'Another tab syncs.',
		off: '',
	});
</script>

{#snippet problem(id: string)}
	{#if problems[id]}<p class="error small problem">{problems[id]}</p>{/if}
	{#if unrelated[id]}
		<!-- (asked twice, like Remove: it can't be undone, and the combined data goes to every device) -->
		<button
			type="button"
			class="combine"
			class:danger={confirming === `combine:${id}`}
			onclick={() => {
				if (confirming !== `combine:${id}`) return void (confirming = `combine:${id}`);
				confirming = null;
				sync.manager.combine(id);
			}}>{confirming === `combine:${id}` ? 'Combine for good' : 'Combine data sets'}</button
		>
	{/if}
{/snippet}

{#snippet details(pcId: string, pcName: string, rows: AddressRow[], connectedAddress: string | null, waiting: string | null | undefined)}
	<div class="details" id="details-{pcId}" role="group" aria-label="Details of {pcName}">
		{#if connectedAddress}<p class="muted small">Connected over {connectedAddress}{addressKind(connectedAddress.replace(/:\d+$/, '')) === 'tailscale' ? ' (Tailscale)' : ''}.</p>{/if}
		<h5>Addresses</h5>
		{#if rows.length === 0}
			<p class="muted small">None known yet: it tells them when it connects.</p>
		{:else}
			<p class="muted small">Tried by priority, lowest first (home network 10, Tailscale 20 unless you set one). A kept address isn’t replaced when there are 8.</p>
			<ul class="addresses">
				{#each rows as row (`${row.address}:${failures}`)}
					<li>
						<span class="address-line">
							<span class="address">{row.address}</span>
							<span class="muted small">{row.kind === 'tailscale' ? 'Tailscale' : row.kind === 'home' ? 'Home network' : 'Not tried'}{row.lastUsed === 0 ? ', never used' : ''}</span>
						</span>
						<label class="small inline">
							Priority
							<input
								type="number"
								min="0"
								max="255"
								inputmode="numeric"
								placeholder={String(row.customPriority ? '' : (row.priority ?? ''))}
								value={row.customPriority ? row.priority : ''}
								disabled={!canChange}
								onchange={(e) => priorityChanged(pcId, row, e.currentTarget)}
							/>
						</label>
						<label class="small inline"><input type="checkbox" checked={row.pinned} disabled={!canChange} onchange={(e) => setAddress(pcId, row, { pinned: e.currentTarget.checked })} /> Keep</label>
						<button type="button" class="end" disabled={!canChange} onclick={() => removeAddress(pcId, row.address)}>Remove</button>
					</li>
				{/each}
			</ul>
		{/if}
		{#if waiting}<p class="muted small">It also has {waiting}, but all 8 are marked Keep: remove one to add this one.</p>{/if}
		{#if failure}<p class="error small" role="alert">{failure}</p>{/if}
	</div>
{/snippet}

<section class="devices" aria-labelledby="devices-heading">
	<h3 id="devices-heading">Devices</h3>
	{#if !enabled}<p class="muted">Turn on sync at the top to pair.</p>{/if}
	{#if desktop}
		{#if desktop.problem}
			<p class="error" role="alert">Syncing can’t start: {desktop.problem}</p>
		{:else if desktop.enabled && desktop.info && !desktop.info.address}
			<p class="muted">Not on the home network or Tailscale.</p>
		{/if}

		<h4>Phones</h4>
		{#if desktop.phones.length === 0}
			<p class="muted">No phones paired.</p>
		{:else}
			<ul>
				{#each desktop.phones as p (p.id)}
					<li>
						<span class="name">{p.name}</span>
						<span class="state" class:on={connected.has(p.id)}>{stateOf(p.id)}</span>
						<button type="button" class:danger={confirming === p.id} onclick={() => remove(p.id)}>{confirming === p.id ? 'Remove for good' : 'Remove'}</button>
						{@render problem(p.id)}
					</li>
				{/each}
			</ul>
		{/if}

		{#if qr}
			<div class="qr">
				<!-- (an SVG made by this app's own desktop side) -->
				<div class="code" aria-label="Pairing code">{@html qr.svg}</div>
				<p>Scan it on the phone under Settings → “Pair with a PC”. Valid for {minutes(left)}.</p>
				<details>
					<summary>Can’t scan it?</summary>
					<code class="payload">{qr.payload}</code>
				</details>
				<button type="button" onclick={hideCode}>Stop pairing</button>
			</div>
		{:else}
			<button type="button" class="primary" disabled={!desktop.info?.address} onclick={showCode}>Pair a phone</button>
		{/if}

		<h4>PCs</h4>
		{#if desktop.pcs.length > 0}
			<ul>
				{#each desktop.pcs as p (p.id)}
					<li>
						<span class="name">{p.name}</span>
						<span class="state" class:on={connected.has(p.id)}>{p.refused ? 'Refused this PC' : stateOf(p.id)}</span>
						{#if p.refused}<button type="button" disabled={!desktop.enabled} onclick={() => void act(() => desktop.askAgain(p.id))}>Ask again</button>{/if}
						<button type="button" aria-expanded={open === p.id} aria-controls="details-{p.id}" onclick={() => toggle(p.id)}>Details</button>
						<button type="button" class:danger={confirming === p.id} onclick={() => remove(p.id, (id) => desktop.forgetPc(id))}>{confirming === p.id ? 'Remove for good' : 'Remove'}</button>
						{@render problem(p.id)}
						{#if open === p.id}{@render details(p.id, p.name, (p.addresses ?? []).map((a) => ({ ...a, kind: a.kind ?? null })), p.connectedAddress ?? null, p.waitingAddress)}{/if}
					</li>
				{/each}
			</ul>
		{/if}
		{#if desktop.pcPairing}
			{@const pairing = desktop.pcPairing}
			<div class="pairing" role="group" aria-label="Pairing with {pairing.peerName}">
				<p>Does {pairing.peerName} show the same code?</p>
				<p class="digits" aria-label="Code">{pairing.code}</p>
				<div class="row">
					<button type="button" class="primary" disabled={pairing.confirmed} onclick={() => void act(() => desktop.confirmPcPairing())}>{pairing.confirmed ? `Waiting for ${pairing.peerName}…` : 'Same code'}</button>
					<button type="button" onclick={() => void act(() => desktop.cancelPcPairing())}>Cancel</button>
				</div>
			</div>
		{:else if unpairedPcs.length > 0}
			<p class="muted small">To pair, open Settings on the other PC too.</p>
			<ul aria-label="PCs on this network">
				{#each unpairedPcs as f (f.id)}
					<li>
						<span class="name">{f.name}</span>
						<button type="button" disabled={startingWith !== null} onclick={() => pairPc(f.id)}>{startingWith === f.id ? 'Pairing…' : 'Pair'}</button>
					</li>
				{/each}
			</ul>
		{:else if desktop.pcs.length === 0 && desktop.enabled}
			<p class="muted">No other PC found. Is {appName} running there and allowed through its firewall?</p>
		{/if}
		{#if desktop.pcPairingResult}
			<p class={desktop.pcPairingResult.ok ? 'ok' : 'error'} role={desktop.pcPairingResult.ok ? 'status' : 'alert'}>{desktop.pcPairingResult.message}</p>
		{/if}

		{#if desktop.keelLinked || desktop.keelSyncs}
			<label class="check">
				<input type="checkbox" checked={desktop.keelSyncs} onchange={(e) => void act(() => desktop.setKeelSyncs(e.currentTarget.checked))} />
				Let Keel sync
			</label>
			<p class="muted small">Keel’s desktop app syncs {appName} on this PC, also while {appName} is closed.</p>
		{/if}

		<details class="requests">
			<summary>Requests from new devices{desktop.blocked.length ? ` (${desktop.blocked.length} blocked)` : ''}</summary>
			{#key failures}
				<label class="check">
					<input type="checkbox" checked={!(desktop.info?.refuseRequests ?? false)} onchange={(e) => void act(() => desktop.setRefuseRequests(!e.currentTarget.checked))} />
					Ask me when an unpaired device wants to sync
				</label>
			{/key}
			<p class="muted small">Off: such requests are refused without asking. Pairing with a code and paired devices aren’t affected.</p>
			<h5>Blocked</h5>
			{#if desktop.blocked.length === 0}
				<p class="muted small">No device blocked.</p>
			{:else}
				<ul aria-label="Blocked devices">
					{#each desktop.blocked as b (b.id)}
						<li>
							<span class="name">{b.name}</span>
							<span class="state">{b.kind === 'phone' ? 'Phone' : 'PC'}</span>
							<button type="button" onclick={() => void act(() => desktop.unblock(b.id))}>Unblock</button>
						</li>
					{/each}
				</ul>
				<p class="muted small">A phone is recognized by its app’s id: one whose app data was cleared can ask again.</p>
			{/if}
		</details>
	{:else if phone}
		{#if STATUS[phone.status]}<p class="muted" aria-live="polite">{STATUS[phone.status]}</p>{/if}
		{#if phone.status !== 'connected' && phone.status !== 'other-tab' && phone.problem}<p class="muted small">{phone.problem}</p>{/if}
		{#if phone.fromKeel}
			<p class="ok" role="status">
				Keel on {phone.fromKeel.from}{phone.fromKeel.added.length ? ` added ${phone.fromKeel.added.join(', ')}` : ''}{phone.fromKeel.added.length && phone.fromKeel.removed.length
					? ' and'
					: ''}{phone.fromKeel.removed.length ? ` removed ${phone.fromKeel.removed.length} PC${phone.fromKeel.removed.length === 1 ? '' : 's'}` : ''}{!phone.fromKeel.added.length &&
				!phone.fromKeel.removed.length
					? ' changed nothing'
					: ''}.
			</p>
		{/if}

		<h4>PCs</h4>
		{#if phone.pairings.length === 0}
			<p class="muted">No PCs paired.</p>
		{:else}
			<ul>
				{#each phone.pairings as p (p.pcId)}
					<li>
						<span class="name">{p.name}</span>
						<span class="state" class:on={connected.has(p.pcId)}>{p.refused ? 'Refused this device' : !p.token ? 'Not accepted yet' : stateOf(p.pcId)}</span>
						{#if p.refused}<button type="button" disabled={!canChange} onclick={() => void act(() => phone.askAgain(p.pcId))}>Ask again</button>{/if}
						<button type="button" aria-expanded={open === p.pcId} aria-controls="details-{p.pcId}" onclick={() => toggle(p.pcId)}>Details</button>
						<button type="button" class:danger={confirming === p.pcId} disabled={!canChange} onclick={() => remove(p.pcId)}>{confirming === p.pcId ? 'Remove for good' : 'Remove'}</button>
						{@render problem(p.pcId)}
						{#if open === p.pcId}{@render details(p.pcId, p.name, phoneRows(p.pcId), connected.has(p.pcId) ? `${p.ip}:${p.port}` : null, p.waitingAddress)}{/if}
					</li>
				{/each}
			</ul>
		{/if}

		{#if !canChange}
			<p class="muted small">Change devices in the tab that syncs.</p>
		{:else if scanning}
			<QrScanner {appName} accept={(text) => parsePairingCode(text, codePrefix) !== null} onfound={pairWith} />
			<button type="button" onclick={() => (scanning = false)}>Cancel</button>
		{:else}
			<p class="muted small">The code is on the PC under Settings → “Pair a phone”.</p>
			<button type="button" class="primary" disabled={pairing || !enabled} onclick={() => ((scanning = true), (failure = null), (message = null))}>
				{pairing ? 'Pairing…' : 'Pair with a PC'}
			</button>
			<details>
				<summary>Enter the code instead</summary>
				<form
					class="typed"
					onsubmit={(e) => {
						e.preventDefault();
						pairWith(typed);
					}}
				>
					<input type="text" autocomplete="off" spellcheck="false" aria-label="Pairing code" placeholder="{codePrefix}|…" bind:value={typed} />
					<button type="submit" disabled={pairing || !enabled || !typed.trim()}>Pair</button>
				</form>
			</details>
		{/if}
	{/if}

	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
	{#if message}<p class="ok" role="status">{message}</p>{/if}

	<h4>This device</h4>
	<form class="rename" onsubmit={rename}>
		<label for="device-name">Name</label>
		<input id="device-name" type="text" autocomplete="off" maxlength="64" disabled={!canChange} bind:value={name} />
		<button type="submit" disabled={!canChange}>Save</button>
	</form>
	<div class="startup">
		<span class="label">Sync when {appName} starts</span>
		{#key failures}<Segmented
			label="Sync when {appName} starts"
			options={[
				{ value: 'on', label: 'On' },
				{ value: 'off', label: 'Off' },
				{ value: 'last', label: 'As last time' },
			]}
			disabled={!canChange}
			bind:value={() => startup, (v) => setStartup(v)}
		/>{/key}
		<p class="muted small">On this device only.</p>
	</div>
</section>

<style>
	.devices {
		display: grid;
		gap: 0.6rem;
	}
	h3 {
		margin: 0;
		font-size: 1.1rem;
	}
	h4 {
		margin: 0.75rem 0 0;
		font-size: 1rem;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.35rem;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.75rem;
	}
	.problem {
		flex-basis: 100%;
	}
	.combine {
		margin-inline-start: auto;
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.state {
		color: var(--muted);
		font-size: 0.85rem;
	}
	.state.on {
		color: var(--positive, var(--accent));
	}
	.muted {
		color: var(--muted);
		margin: 0;
	}
	.small {
		font-size: 0.85rem;
	}
	.error {
		color: var(--negative);
		margin: 0;
	}
	.ok {
		color: var(--positive, var(--accent));
		margin: 0;
	}
	.qr {
		display: grid;
		gap: 0.5rem;
		justify-items: start;
	}
	.code {
		background: #fff;
		padding: 0.5rem;
		border-radius: 0.5rem;
		line-height: 0;
	}
	.code :global(svg) {
		width: min(16rem, 70vw);
		height: auto;
	}
	.qr p {
		margin: 0;
	}
	.payload {
		display: block;
		overflow-wrap: anywhere;
		/* (one tap selects all of it, to copy) */
		-webkit-user-select: all;
		user-select: all;
		-webkit-touch-callout: default;
	}
	.pairing {
		display: grid;
		gap: 0.5rem;
		justify-items: start;
	}
	.pairing p {
		margin: 0;
	}
	.digits {
		font-size: 2rem;
		font-variant-numeric: tabular-nums;
		letter-spacing: 0.1em;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.typed,
	.rename {
		display: flex;
		gap: 0.5rem;
		align-items: center;
		margin-top: 0.4rem;
	}
	.typed input,
	.rename input {
		flex: 1;
		min-width: 0;
	}
	.rename label {
		color: var(--muted);
	}
	button.danger {
		border-color: var(--negative);
		color: var(--negative);
	}
	h5 {
		margin: 0.4rem 0 0;
		font-size: 0.9rem;
	}
	.details {
		flex-basis: 100%;
		display: grid;
		gap: 0.35rem;
		padding: 0.5rem 0 0.5rem 0.75rem;
		border-inline-start: 2px solid var(--border);
	}
	.details p,
	.requests p {
		margin: 0;
	}
	.addresses {
		gap: 0.6rem;
	}
	.addresses li {
		gap: 0.3rem 0.9rem;
	}
	.address-line {
		flex-basis: 100%;
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0 0.6rem;
	}
	label.inline {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		white-space: nowrap;
	}
	.end {
		margin-inline-start: auto;
	}
	.address {
		font-variant-numeric: tabular-nums;
		overflow-wrap: anywhere;
	}
	.addresses input[type='number'] {
		width: 4.5rem;
	}
	.requests {
		display: grid;
		gap: 0.4rem;
		margin-top: 0.5rem;
	}
	.requests summary {
		cursor: pointer;
		min-height: var(--tap, auto);
		display: flex;
		align-items: center;
	}
	.check {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.startup {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.35rem;
		margin-top: 0.5rem;
	}
	.startup .label {
		color: var(--muted);
	}
</style>
