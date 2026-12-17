<!--
	A PC's addresses as Keel knows them (from every app on every PC: known.ts), in the order the
	user's devices try them: moved up and down, kept, removed, or added by hand. Each change goes to
	every app on the user's devices.
-->
<script lang="ts">
	import { errorMessage } from 'keel/ui';
	import { addAddress, addressRows, editedAddresses, type AddressRow } from './known';
	import { seenText } from './model';
	import type { DeviceStore } from './store.svelte';

	let { store, device }: { store: DeviceStore; device: string } = $props();

	const rows = $derived(addressRows(store.data.addresses[device]));
	let typed = $state('');
	let failure = $state<string | null>(null);

	function save(next: readonly AddressRow[], removed: string | null = null) {
		failure = null;
		store.learnAddresses(device, editedAddresses(store.data.addresses[device], next, removed, Date.now()));
	}

	function move(i: number, by: -1 | 1) {
		const next = [...rows];
		[next[i], next[i + by]] = [next[i + by]!, next[i]!];
		save(next);
	}

	function add(e: SubmitEvent) {
		e.preventDefault();
		try {
			save(addAddress(rows, typed));
			typed = '';
		} catch (err) {
			failure = errorMessage(err);
		}
	}
</script>

<div class="card s-addresses">
	<h3>Addresses</h3>
	{#if rows.length === 0}<p class="card-note">None known yet.</p>{/if}
	{#each rows as row, i (row.ip)}
		<div class="address">
			<div class="label mono">{row.ip}</div>
			<div class="sub">{row.seen ? seenText(row.seen * 1000) : 'Added by hand'}</div>
			<div class="actions">
				<button type="button" class="small" aria-label="Try {row.ip} earlier" disabled={i === 0} onclick={() => move(i, -1)}>↑</button>
				<button type="button" class="small" aria-label="Try {row.ip} later" disabled={i === rows.length - 1} onclick={() => move(i, 1)}>↓</button>
				<label class="keep"><input type="checkbox" checked={row.pinned} disabled={row.seen === 0} onchange={(e) => save(rows.map((r, j) => (j === i ? { ...r, pinned: e.currentTarget.checked } : r)))} /> Keep</label>
				<button type="button" class="small" onclick={() => save(rows, row.ip)}>Remove</button>
			</div>
		</div>
	{/each}
	<form class="card-row" onsubmit={add}>
		<input class="grow" aria-label="Address to add" placeholder="Add an address" bind:value={typed} />
		<button type="submit" class="small" disabled={!typed.trim()}>Add</button>
	</form>
	{#if failure}<p class="card-note error" role="alert">{failure}</p>{/if}
</div>

<style>
	.address {
		display: grid;
		gap: 0.15rem;
		padding: 0.6rem 1rem;
	}
	.address + .address,
	.address + form {
		border-top: 1px solid var(--hairline);
	}
	.address .label {
		overflow-wrap: anywhere;
	}
	.address .sub {
		font-size: 0.8rem;
		color: var(--muted);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem;
		margin-top: 0.3rem;
	}
	form input {
		min-width: 0;
	}
	.keep {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		font-size: 0.85rem;
		white-space: nowrap;
	}
</style>
