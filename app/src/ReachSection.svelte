<!--
	Settings → How your devices reach this PC: this PC's addresses in the order every app on the
	user's phones and other PCs tries them, which ones they keep, and which ones they forget (reach.ts;
	written for Keel and every app here, told on every connection).
-->
<script lang="ts">
	import { invoke } from '@tauri-apps/api/core';
	import { errorMessage } from 'keel/ui';
	import { move, pin, reachList, remove, restore, toReach, type Reach, type ReachList } from './reach';

	let current = $state<readonly string[]>([]);
	let list = $state.raw<ReachList | null>(null);
	/** The last one saved (a change is always after it) */
	let saved: Reach | null = null;
	let failure = $state<string | null>(null);

	void invoke<{ current: string[]; reach: Reach | null }>('keel_reach').then(
		(view) => {
			current = view.current;
			saved = view.reach;
			list = reachList(view.current, view.reach);
		},
		(e: unknown) => (failure = errorMessage(e)),
	);

	async function save(next: ReachList) {
		list = next;
		failure = null;
		try {
			const reach = toReach(next, Date.now(), saved);
			saved = reach;
			const failed = await invoke<string[]>('keel_set_reach', { reach });
			if (failed.length) failure = `Not saved for ${failed.join('; ')}`;
		} catch (e) {
			failure = errorMessage(e);
		}
	}
</script>

<section class="reach" aria-labelledby="reach-heading">
	<h3 id="reach-heading">How your devices reach this PC</h3>
	{#if list}
		{#if list.rows.length === 0}
			<p class="muted">This PC isn’t on a network now.</p>
		{:else}
			<ol aria-label="Addresses, in the order they’re tried">
				{#each list.rows as row, i (row.ip)}
					<li>
						<span class="address"><span class="ip">{row.ip}</span><span class="muted small">{row.here ? 'on this PC now' : 'not on this PC now'}</span></span>
						<span class="actions">
							<button type="button" aria-label={`Try ${row.ip} earlier`} disabled={i === 0} onclick={() => void save(move(list!, i, -1))}>↑</button>
							<button type="button" aria-label={`Try ${row.ip} later`} disabled={i === list.rows.length - 1} onclick={() => void save(move(list!, i, 1))}>↓</button>
							<label><input type="checkbox" checked={row.pinned} onchange={(e) => void save(pin(list!, i, e.currentTarget.checked))} /> Keep</label>
							{#if !row.here}<button type="button" onclick={() => void save(remove(list!, i))}>Remove</button>{/if}
						</span>
					</li>
				{/each}
			</ol>
		{/if}
		{#if list.removed.length}
			<ul class="removed" aria-label="Removed addresses">
				{#each list.removed as ip (ip)}
					<li><span class="ip">{ip}</span> <span class="muted small">removed</span> <button type="button" onclick={() => void save(restore(list!, ip, current))}>Use again</button></li>
				{/each}
			</ul>
		{/if}
		<p class="muted small">Your apps on your phones and other PCs try these in this order. Keep: remembered while this PC isn’t on that network. Remove (once this PC is no longer on it): forgotten on every device.</p>
	{/if}
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
</section>

<style>
	.reach {
		display: grid;
		gap: 0.5rem;
	}
	h3 {
		margin: 0;
		font-size: 1.1rem;
	}
	ol,
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 0.35rem;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		align-items: center;
	}
	.address {
		display: grid;
	}
	.ip {
		font-variant-numeric: tabular-nums;
	}
	.actions {
		display: flex;
		gap: 0.35rem;
		align-items: center;
		margin-left: auto;
	}
	label {
		display: flex;
		gap: 0.3rem;
		align-items: center;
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
</style>
