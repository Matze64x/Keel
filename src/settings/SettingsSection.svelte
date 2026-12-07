<!--
	One section of Settings: its heading and content, whose direct children are styled alike in every
	app (`label`, `p`, `.muted` notes, `.error` lines). SettingsDialog draws the line between sections.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';

	let { title, children }: { title: string; children: Snippet } = $props();

	const id = `settings-${Math.random().toString(36).slice(2)}`;
</script>

<section class="settings-section" aria-labelledby={id}>
	<h3 {id}>{title}</h3>
	{@render children()}
</section>

<style>
	.settings-section {
		display: grid;
		gap: 0.5rem;
	}
	h3 {
		margin: 0;
		font-size: 1.1rem;
	}
	/* (direct children only: not into a component or dialog inside the section) */
	.settings-section > :global(p) {
		margin: 0;
	}
	.settings-section > :global(label),
	.settings-section > :global(.muted) {
		color: var(--muted);
	}
	.settings-section > :global(.muted) {
		font-size: 0.85rem;
	}
	.settings-section > :global(.error) {
		color: var(--negative);
	}
</style>
