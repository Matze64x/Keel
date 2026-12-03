<!--
	What a screen shows while it has nothing: what's missing, and (with `action`) the button that adds
	the first one, e.g. "No habits yet." + "Add a habit". The text names no key or gesture ("press
	n", "tap +"): the button is the way on every device.
-->
<script lang="ts">
	let { text, action, onaction }: { text: string; action?: string; onaction?: () => void } = $props();
</script>

<div class="empty-state">
	<p>{text}</p>
	{#if action && onaction}<button type="button" class="primary" onclick={onaction}>{action}</button>{/if}
</div>

<style>
	.empty-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.75rem;
		padding: 2.5rem 1rem;
		text-align: center;
	}
	p {
		margin: 0;
		color: var(--muted);
	}
</style>
