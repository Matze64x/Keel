<!--
	One section of Settings: its heading and content, whose direct children are styled alike in every
	app (`label`, `p`, `.muted` notes, `.error` lines). In SettingsDialog's menu it's a button on the
	main page and opens as a pane of its own (`menu.ts`); elsewhere it's shown as it is. `bare`: only
	the content (for a part with its own heading, e.g. Devices).
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { menuOf } from './menu';

	let { title, bare = false, children }: { title: string; bare?: boolean; children: Snippet } = $props();

	const id = `settings-${Math.random().toString(36).slice(2)}`;
	const menu = menuOf();
</script>

{#if menu && menu.open === null}
	<button type="button" class="settings-entry" data-title={title} onclick={() => menu.show(title)}><span>{title}</span><span class="chevron" aria-hidden="true">›</span></button>
{:else if !menu || menu.open === title}
	{#if bare}
		{@render children()}
	{:else}
		<section class="settings-section" aria-labelledby={id}>
			<h3 {id}>{title}</h3>
			{@render children()}
		</section>
	{/if}
{/if}

<style>
	.settings-section {
		display: grid;
		/* (the column fits the pane: a field's natural width doesn't widen it past a phone's screen) */
		grid-template-columns: minmax(0, 1fr);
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
	.settings-entry {
		display: flex;
		align-items: center;
		justify-content: space-between;
		width: 100%;
		min-height: var(--tap, 2.5rem);
		text-align: start;
		font-size: 1rem;
	}
	.chevron {
		color: var(--muted);
		font-size: 1.3rem;
		line-height: 1;
	}
</style>
