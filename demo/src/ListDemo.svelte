<!--
	The demo of `SelectableList`: two lists in one view (`shared`), a long one (5000 rows: only those
	near the screen are rendered) opened by a click, a short one opened by a double click.
-->
<script lang="ts">
	import { SelectableList } from 'keel/ui';

	interface Row {
		readonly id: string;
		readonly name: string;
	}
	const many: Row[] = Array.from({ length: 5000 }, (_, i) => ({ id: `r${i}`, name: `Row ${i + 1}` }));
	const few: Row[] = ['Apple', 'Pear', 'Plum'].map((name) => ({ id: name.toLowerCase(), name }));

	let selectedMany = $state<string | null>(null);
	let selectedFew = $state<string | null>(null);
	let opened = $state('nothing');
	/** Whether the lists' view is the one shown (keys apply; `shared: 'first'` takes the focus when it becomes so) */
	let active = $state(true);
	let showSelection = $state(true);
	let selectionBar = $state(true);
	/** Whether the long list exists at all (an app's tab that renders its list only while shown) */
	let rowsShown = $state(true);
</script>

<section>
	<h2>Lists</h2>
	<p>Opened: {opened}</p>
	<label><input type="checkbox" bind:checked={active} /> Lists active</label>
	<label><input type="checkbox" bind:checked={showSelection} /> Show the fruit selection</label>
	<label><input type="checkbox" bind:checked={selectionBar} /> Selection bar</label>
	<label><input type="checkbox" bind:checked={rowsShown} /> Rows shown</label>
	<SelectableList items={few} key={(r) => r.id} bind:selected={selectedFew} label="Fruit" {active} {showSelection} cards shared="other" group="Fruit" itemName="fruit" open="double-click" onopen={(r) => (opened = r.name)}>
		{#snippet row(r)}<span class="row">{r.name}</span>{/snippet}
		{#snippet empty()}<p>No fruit.</p>{/snippet}
	</SelectableList>
	{#if rowsShown}
		<SelectableList items={many} key={(r) => r.id} bind:selected={selectedMany} label="Rows" {active} {selectionBar} shared="first" group="Rows" itemName="row" onopen={(r) => (opened = r.name)}>
			{#snippet row(r)}<span class="row">{r.name}</span>{/snippet}
			{#snippet empty()}<p>No rows.</p>{/snippet}
		</SelectableList>
	{/if}
</section>

<style>
	.row {
		display: block;
		padding: 0.5rem;
	}
</style>
