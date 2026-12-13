<!--
	The log, readable in the app (Settings → App → Log): newest first, all lines or only problems
	(warnings and errors), a search, and Clear. (Copy log is AppSection's own button.)
	In the desktop app it has the Rust side's lines too ([pc]). Loads when opened; Refresh reads it again.
-->
<script lang="ts">
	import { formatTime, log, type LogEntry } from '../log';
	import Segmented from '../ui/Segmented.svelte';

	let entries = $state.raw<readonly LogEntry[]>([]);
	let pcProblem = $state<string | null>(null);
	let loaded = $state(false);
	let filter = $state<'all' | 'problems'>('all');
	let search = $state('');
	let confirmingClear = $state(false);

	const shown = $derived.by(() => {
		const words = search.trim().toLowerCase();
		return entries
			.filter((e) => (filter === 'all' || e.level !== 'info') && (!words || `${e.area} ${e.message}`.toLowerCase().includes(words)))
			.reverse();
	});

	async function load() {
		const read = await log.read();
		entries = read.entries;
		pcProblem = read.pc;
		loaded = true;
	}

	async function clear() {
		if (!confirmingClear) return void (confirmingClear = true);
		confirmingClear = false;
		await log.clear();
		await load();
	}

	/** "14:03:12", with the day if it isn't today */
	function when(ms: number): string {
		const full = formatTime(ms);
		const today = formatTime(Date.now()).slice(0, 10);
		return full.startsWith(today) ? full.slice(11, 19) : full.slice(0, 19);
	}
</script>

<details
	class="log-view"
	ontoggle={(e) => {
		confirmingClear = false;
		if ((e.currentTarget as HTMLDetailsElement).open) void load();
	}}
>
	<summary>Log</summary>
	<div class="controls">
		<Segmented
			label="Lines"
			options={[
				{ value: 'all', label: 'All' },
				{ value: 'problems', label: 'Problems' },
			]}
			bind:value={filter}
		/>
		<input type="search" placeholder="Search" aria-label="Search the log" bind:value={search} />
	</div>
	<div class="buttons">
		<button type="button" onclick={() => void load()}>Refresh</button>
		<button type="button" class:danger={confirmingClear} onclick={() => void clear()}>{confirmingClear ? 'Clear for good' : 'Clear'}</button>
	</div>
	{#if pcProblem}<p class="muted note">The PC’s lines can’t be read: {pcProblem}</p>{/if}
	{#if entries.some((e) => e.area.startsWith('[pc]'))}<p class="muted note">Clear removes this window’s lines; the PC’s own lines ([pc]) stay until the app restarts.</p>{/if}
	{#if loaded}
		{#if shown.length === 0}
			<p class="muted">{entries.length === 0 ? 'The log is empty.' : 'No lines match.'}</p>
		{:else}
			<ol class="lines" aria-label="Log lines, newest first">
				{#each shown as e}
					<li class={e.level}>
						<span class="time">{when(e.time)}</span>
						<span class="area">{e.area}</span>
						<span class="message">{e.message}</span>
					</li>
				{/each}
			</ol>
		{/if}
	{/if}
</details>

<style>
	.log-view {
		width: 100%;
	}
	summary {
		cursor: pointer;
		min-height: var(--tap, auto);
		display: flex;
		align-items: center;
	}
	/* (a flex summary loses the browser's marker) */
	summary::before {
		content: '▸';
		display: inline-block;
		width: 1em;
		color: var(--muted);
	}
	details[open] > summary::before {
		content: '▾';
	}

	.controls,
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-top: 0.5rem;
		align-items: center;
	}
	.controls input {
		flex: 1;
		min-width: 8rem;
	}
	.lines {
		list-style: none;
		margin: 0.5rem 0 0;
		padding: 0.5rem;
		max-height: 22rem;
		overflow: auto;
		border: 1px solid var(--border);
		border-radius: 0.5rem;
		font-size: 0.8rem;
		display: grid;
		gap: 0.3rem;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.5rem;
		overflow-wrap: anywhere;
	}
	.time,
	.area {
		color: var(--muted);
		font-variant-numeric: tabular-nums;
	}
	.message {
		flex-basis: 100%;
	}
	li.warn .message {
		color: var(--warning, var(--negative));
	}
	li.error .message {
		color: var(--negative);
	}
	.muted {
		color: var(--muted);
		margin: 0.5rem 0 0;
	}
	.note {
		font-size: 0.85rem;
	}
	button.danger {
		border-color: var(--negative);
		color: var(--negative);
	}
</style>
