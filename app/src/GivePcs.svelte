<!--
	Giving a phone this app's copies on the user's other PCs (see phones.svelte.ts): the user ticks
	the PCs the phone should sync with, then opens the app on the phone (sync on); Keel answers it in
	this PC's app's place, gives it those PCs, and says what the phone knows now.
-->
<script lang="ts">
	import { Modal } from 'keel/ui';
	import type { Device, InstalledApp } from './apps';
	import type { KeelNet, Other } from './net.svelte';
	import { PhoneHandoff } from './phones.svelte';

	let { app, phone, others, net, onclose }: { app: InstalledApp; phone: Device; others: readonly Other[]; net: KeelNet; onclose: () => void } = $props();

	// (by default the PCs this app is paired with: the phone then syncs with the same ones)
	// svelte-ignore state_referenced_locally
	let give = $state<Record<string, boolean>>(Object.fromEntries(others.map((o) => [o.peer.id, (o.here && o.there) || o.theirs.phones.includes(phone.id)])));
	let handoff = $state<PhoneHandoff | null>(null);
	let failure = $state<string | null>(null);
	let starting = $state(false);

	async function start() {
		if (starting || handoff) return;
		starting = true;
		failure = null;
		const h = new PhoneHandoff(
			app,
			phone,
			others.map((other) => ({ other, give: give[other.peer.id] ?? false })),
			net,
		);
		try {
			await h.start();
			handoff = h;
		} catch (e) {
			failure = e instanceof Error ? e.message : String(e);
		} finally {
			starting = false;
		}
	}

	function again() {
		handoff = null;
		void start();
	}

	function close() {
		if (handoff && handoff.state.step !== 'done') handoff.stop();
		onclose();
	}
</script>

<Modal title="Give PCs to {phone.name}" onclose={close}>
	<div class="give">
		{#if !handoff}
			<p>Which of your other PCs should {phone.name} sync {app.name} with?</p>
			<ul aria-label="Other PCs">
				{#each others as other (other.peer.id)}
					<li>
						<label><input type="checkbox" bind:checked={give[other.peer.id]} /> {other.peer.name}</label>
						{#if !(other.here && other.there)}<span class="muted small">({app.name} isn’t paired between this PC and {other.peer.name})</span>{/if}
					</li>
				{/each}
			</ul>
			<div class="row">
				<button type="button" class="primary" disabled={starting} onclick={() => void start()}>Start</button>
				<button type="button" onclick={close}>Cancel</button>
			</div>
		{:else if handoff.state.step === 'waiting'}
			<p role="status">Now open {app.name} on {phone.name} and turn on its sync. Keel answers it instead of {app.name} on this PC.</p>
			<p class="muted small">Don’t open {app.name} on this PC meanwhile.</p>
			<div class="row"><button type="button" onclick={close}>Cancel</button></div>
		{:else if handoff.state.step === 'giving'}
			<p role="status">Giving {phone.name} the PCs…</p>
		{:else if handoff.state.step === 'done'}
			<p class="ok" role="status">Done: {phone.name} now syncs {app.name} with {handoff.state.knows.join(', ') || 'no PC'}.</p>
			{#each handoff.state.failed as line (line)}<p class="error">{line}</p>{/each}
			<div class="row"><button type="button" class="primary" onclick={close}>Done</button></div>
		{:else}
			<p class="error" role="alert">{handoff.state.error}</p>
			<div class="row">
				<button type="button" onclick={again}>Try again</button>
				<button type="button" onclick={close}>Close</button>
			</div>
		{/if}
		{#if failure}<p class="error" role="alert">{failure}</p>{/if}
	</div>
</Modal>

<style>
	.give {
		display: grid;
		gap: 0.6rem;
	}
	p {
		margin: 0;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.35rem;
	}
	.row {
		display: flex;
		gap: 0.5rem;
		justify-content: flex-end;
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
	.ok {
		color: var(--positive);
	}
</style>
