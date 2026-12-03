<!--
	The top of a screen below a tab (a lesson, a habit's details, a note): ‹ back at the far left,
	the title, then whatever the screen adds on the right. Every app's way back from such a screen
	(Escape is the app's to bind).
-->
<script lang="ts">
	import type { Snippet } from 'svelte';

	let { title, backLabel = 'Back', onback, children }: { title: Snippet | string; backLabel?: string; onback: () => void; children?: Snippet } = $props();
</script>

<div class="page-bar">
	<button type="button" class="back" aria-label={backLabel} title={backLabel} onclick={onback}>‹</button>
	<div class="title">
		{#if typeof title === 'string'}<h2>{title}</h2>{:else}{@render title()}{/if}
	</div>
	{@render children?.()}
</div>

<style>
	.page-bar {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-height: var(--tap);
	}
	.back {
		border: none;
		background: none;
		font-size: 1.8rem;
		line-height: 1;
		padding: 0 0.4rem;
		min-width: var(--tap);
		min-height: var(--tap);
		color: var(--text);
	}
	.title {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: baseline;
		gap: 0.5rem;
	}
	h2 {
		margin: 0;
		font-size: 1.2rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
