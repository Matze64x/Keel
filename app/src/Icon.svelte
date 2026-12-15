<!-- Keel's few icons (line drawings in the text's color) -->
<script lang="ts">
	let { name }: { name: 'pc' | 'phone' | 'warning' | 'plus' } = $props();
</script>

<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
	{#if name === 'pc'}
		<rect x="2.5" y="4" width="19" height="12.5" rx="2" /><path d="M8 20.5h8M12 16.5v4" />
	{:else if name === 'phone'}
		<rect x="6.5" y="2.5" width="11" height="19" rx="2.5" /><path d="M11 18h2" />
	{:else if name === 'warning'}
		<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4M12 17h.01" />
	{:else}
		<path d="M12 5v14M5 12h14" />
	{/if}
</svg>

<style>
	.icon {
		width: 1.1rem;
		height: 1.1rem;
		flex: none;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.8;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
</style>
