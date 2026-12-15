<!--
	Keel on the user's other PCs (the Connect switch is in the header): the paired Keels and whether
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

<section class="pcs" aria-label="Keel on other PCs">
	{#if net.problem}
		<p class="error">{net.problem}</p>
	{:else if !net.enabled}
		<p class="muted">Turn on Connect to find Keel on your other PCs (on your own network only).</p>
	{:else}
		<p class="muted">While Keel runs on both and is connected, their apps can be changed from here.</p>
	{/if}

	{#if net.pcs.length > 0}
		<div class="card">
			<h3>Paired</h3>
			<ul aria-label="Paired PCs">
				{#each net.pcs as pc (pc.id)}
					{@const on = net.connected.includes(pc.id) && !net.incompatible[pc.id]}
					<li class="card-row">
						<span class="grow label">{pc.name}</span>
						{#if net.incompatible[pc.id]}
							<span class="pill tone-warn">Another version of Keel: update both</span>
						{:else if net.enabled}
							<span class="pill tone-{on ? 'ok' : 'off'}"><span class="dot" aria-hidden="true"></span>{on ? 'Connected' : 'Not connected'}</span>
						{/if}
						<button type="button" class="small danger" class:confirm={confirming === pc.id} onclick={() => remove(pc.id)}>{confirming === pc.id ? 'Remove for good' : 'Remove'}</button>
					</li>
				{/each}
			</ul>
			{#if net.enabled && net.pcs.some((pc) => !pc.refused && !net.connected.includes(pc.id))}
				<div class="card-row"><button type="button" class="link" onclick={() => void act(() => net.retry())}>Connect now</button></div>
			{/if}
		</div>
	{/if}

	{#if net.enabled}
		{#if net.pairing}
			{@const pairing = net.pairing}
			<div class="card pairing" role="group" aria-label="Pairing with {pairing.peerName}">
				<p>Does {pairing.peerName} show the same code?</p>
				<p class="digits" aria-label="Code">{pairing.code}</p>
				<div class="row">
					<button type="button" class="primary" disabled={pairing.confirmed} onclick={() => void act(() => net.confirmPairing())}>{pairing.confirmed ? `Waiting for ${pairing.peerName}…` : 'Same code'}</button>
					<button type="button" onclick={() => void act(() => net.cancelPairing())}>Cancel</button>
				</div>
			</div>
		{:else if pairingOpen}
			<div class="card">
				<h3>On this network</h3>
				{#if unpaired.length === 0}
					<p class="card-note">No other PC with Keel found yet.</p>
				{:else}
					<ul aria-label="PCs on this network">
						{#each unpaired as pc (pc.id)}
							<li class="card-row">
								<span class="grow label">{pc.name}</span>
								<button type="button" class="small primary" onclick={() => void act(() => net.pair(pc.id))}>Pair</button>
							</li>
						{/each}
					</ul>
				{/if}
				<p class="card-note">Open “Pair a PC” in Keel on the other PC too.</p>
			</div>
			<div class="row"><button type="button" onclick={() => (pairingOpen = false)}>Done</button></div>
		{:else}
			<div class="row"><button type="button" class="primary" onclick={() => (pairingOpen = true)}>Pair a PC</button></div>
		{/if}
		{#if net.pairingResult}
			<p class={net.pairingResult.ok ? 'ok' : 'error'} role={net.pairingResult.ok ? 'status' : 'alert'}>{net.pairingResult.message}</p>
		{/if}
	{/if}
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
</section>

<style>
	.pcs {
		display: grid;
		gap: 0.75rem;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 0.6rem;
	}
	.pairing {
		display: grid;
		gap: 0.5rem;
		padding: 0.9rem 1rem;
	}
	.digits {
		font-size: 1.8rem;
		font-weight: 600;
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
</style>
