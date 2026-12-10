<!--
	Keel on the user's other PCs: networking (off at every start), the paired Keels and whether
	they're connected, and pairing another one (both compare a code; the other PC must have this
	panel open too, as the apps allow pairing only while their Settings are open).
-->
<script lang="ts">
	import { errorMessage } from 'keel/ui';
	import type { KeelNet } from './net.svelte';

	let { net }: { net: KeelNet } = $props();

	let pairingOpen = $state(false);
	let failure = $state<string | null>(null);
	/** The paired Keel whose removal waits for a second click */
	let confirming = $state<string | null>(null);

	async function act(action: () => Promise<unknown>) {
		failure = null;
		try {
			await action();
		} catch (e) {
			failure = errorMessage(e);
		}
	}

	$effect(() => {
		net.setPairingAllowed(pairingOpen && net.enabled);
		return () => net.setPairingAllowed(false);
	});

	const unpaired = $derived(net.found.filter((f) => !net.pcs.some((p) => p.id === f.id)));

	// (a removal waiting for its second click doesn't outlast the list it was in)
	$effect(() => {
		void net.pcs;
		confirming = null;
	});

	function remove(id: string) {
		if (confirming !== id) return void (confirming = id);
		confirming = null;
		void act(() => net.forget(id));
	}
</script>

<section class="pcs" aria-labelledby="other-pcs">
	<header>
		<h2 id="other-pcs">Other PCs</h2>
		<label class="switch">
			<input
				type="checkbox"
				role="switch"
				checked={net.enabled}
				disabled={!net.info}
				onchange={(e) => {
					const on = e.currentTarget.checked;
					// (shows the state there is: it changes when it's switched, not if switching fails)
					e.currentTarget.checked = net.enabled;
					void act(() => net.setEnabled(on));
				}}
			/>
			Connect
		</label>
	</header>
	{#if net.problem}
		<p class="error">{net.problem}</p>
	{:else if !net.enabled}
		<p class="muted">Keel on your other PCs: to pair an app between this PC and another, connect both (on your own network only).</p>
	{/if}

	{#if net.pcs.length > 0}
		<ul aria-label="Paired PCs">
			{#each net.pcs as pc (pc.id)}
				<li>
					<span class="name">{pc.name}</span>
					<span class="state" class:on={net.connected.includes(pc.id) && !net.incompatible[pc.id]}
						>{net.incompatible[pc.id] ? 'another version of Keel: update both' : net.connected.includes(pc.id) ? 'connected' : net.enabled ? 'not connected' : ''}</span
					>
					<button type="button" class:danger={confirming === pc.id} onclick={() => remove(pc.id)}>{confirming === pc.id ? 'Remove for good' : 'Remove'}</button>
				</li>
			{/each}
		</ul>
	{/if}

	{#if net.enabled}
		{#if net.pairing}
			{@const pairing = net.pairing}
			<div class="pairing" role="group" aria-label="Pairing with {pairing.peerName}">
				<p>Does {pairing.peerName} show the same code?</p>
				<p class="digits" aria-label="Code">{pairing.code}</p>
				<div class="row">
					<button type="button" class="primary" disabled={pairing.confirmed} onclick={() => void act(() => net.confirmPairing())}>{pairing.confirmed ? `Waiting for ${pairing.peerName}…` : 'Same code'}</button>
					<button type="button" onclick={() => void act(() => net.cancelPairing())}>Cancel</button>
				</div>
			</div>
		{:else if pairingOpen}
			<p class="muted">Open “Pair a PC” in Keel on the other PC too.</p>
			{#if unpaired.length === 0}
				<p class="muted">No other PC with Keel found yet.</p>
			{:else}
				<ul aria-label="PCs on this network">
					{#each unpaired as pc (pc.id)}
						<li>
							<span class="name">{pc.name}</span>
							<button type="button" onclick={() => void act(() => net.pair(pc.id))}>Pair</button>
						</li>
					{/each}
				</ul>
			{/if}
			<div class="row"><button type="button" onclick={() => (pairingOpen = false)}>Done</button></div>
		{:else}
			<div class="row"><button type="button" onclick={() => (pairingOpen = true)}>Pair a PC</button></div>
		{/if}
		{#if net.pairingResult}
			<p class={net.pairingResult.ok ? 'ok' : 'error'} role={net.pairingResult.ok ? 'status' : 'alert'}>{net.pairingResult.message}</p>
		{/if}
	{/if}
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
</section>

<style>
	.pcs {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 0.5rem;
		padding: 0.75rem 1rem;
		display: grid;
		gap: 0.4rem;
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
	}
	h2 {
		margin: 0;
		font-size: 1.15rem;
	}
	.switch {
		display: flex;
		align-items: center;
		gap: 0.4rem;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.35rem;
	}
	li,
	.row {
		display: flex;
		align-items: center;
		gap: 0.75rem;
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
		color: var(--positive);
	}
	.pairing {
		display: grid;
		gap: 0.4rem;
	}
	.digits {
		font-size: 1.6rem;
		letter-spacing: 0.15em;
		font-variant-numeric: tabular-nums;
	}
	p {
		margin: 0;
	}
	.muted {
		color: var(--muted);
	}
	.error {
		color: var(--negative);
	}
	.ok {
		color: var(--positive);
	}
	button.danger {
		border-color: var(--negative);
		color: var(--negative);
	}
</style>
