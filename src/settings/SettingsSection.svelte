<!--
	One section of Settings: its heading and content, whose direct children are styled alike in every
	app (`label`, `p`, `.muted` notes, `.error` lines), on a card. In SettingsDialog's menu it's a row
	on the main page (an icon, its title, its current value, a chevron) and opens as a pane of its own
	(`menu.ts`); elsewhere it's shown as it is. `bare`: only the content (for a part with its own
	heading, e.g. Devices); `cards`: the content draws its own cards (e.g. DataSection), no card
	around it. `value`: what the row shows on the right, e.g. the choice made ("Automatic").
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { menuOf } from './menu';

	let {
		title,
		bare = false,
		cards = false,
		value = '',
		children,
	}: { title: string; bare?: boolean; cards?: boolean; value?: string; children: Snippet } = $props();

	const id = `settings-${Math.random().toString(36).slice(2)}`;
	const menu = menuOf();

	/** The menu row's icon: Keel's sections and Days have their own, an app's section its first letter */
	const ICONS: Record<string, string> = {
		Appearance: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>',
		Days: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
		Sync: '<path d="M4 9a8 8 0 0 1 14-3l2 2M20 15a8 8 0 0 1-14 3l-2-2"/><path d="M20 4v4h-4M4 20v-4h4"/>',
		Data: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
		App: '<circle cx="12" cy="12" r="8"/><path d="M12 11v5M12 8h.01"/>',
	};
	const TONES: Record<string, string> = { Appearance: 'muted', Days: 'warning', Sync: 'positive', Data: 'accent', App: 'text' };
	const icon = $derived(ICONS[title]);
	const tone = $derived(TONES[title] ?? 'muted');
</script>

{#if menu && menu.open === null}
	<button type="button" class="settings-entry" data-title={title} aria-label={title} aria-describedby={value ? `${id}-value` : undefined} onclick={(e) => menu.show(title, e.detail > 0)}>
		<span class="icon tone-{tone}" aria-hidden="true">
			{#if icon}<svg viewBox="0 0 24 24">{@html icon}</svg>{:else}{title.charAt(0)}{/if}
		</span>
		<span class="title">{title}</span>
		{#if value}<span class="value" id="{id}-value">{value}</span>{/if}
		<span class="chevron" aria-hidden="true">›</span>
	</button>
{:else if !menu || menu.open === title}
	{#if bare}
		{@render children()}
	{:else}
		<section class="settings-section" aria-labelledby={id}>
			<h3 {id}>{title}</h3>
			{#if cards}
				{@render children()}
			{:else}
				<div class="card">{@render children()}</div>
			{/if}
		</section>
	{/if}
{/if}

<style>
	.settings-section {
		display: grid;
		/* (the column fits the pane: a field's natural width doesn't widen it past a phone's screen) */
		grid-template-columns: minmax(0, 1fr);
		gap: 0.75rem;
	}
	h3 {
		margin: 0;
		font-size: 1.5rem;
	}
	.card {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.5rem;
		padding: 0.9rem 1rem;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 0.75rem;
	}
	/* (direct children only: not into a component or dialog inside the section) */
	.card > :global(p) {
		margin: 0;
	}
	.card > :global(label),
	.card > :global(.muted) {
		color: var(--muted);
	}
	.card > :global(.muted) {
		font-size: 0.85rem;
	}
	.card > :global(.error) {
		color: var(--negative);
	}

	/* the menu: rows on one card per group (SettingsDialog's .group), hairlines between them */
	.settings-entry {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		width: 100%;
		min-height: max(var(--tap, 2.5rem), 3.1rem);
		margin: 0;
		padding: 0.45rem 0.9rem;
		text-align: start;
		font-size: 1rem;
		background: var(--surface);
		border: none;
		border-radius: 0;
	}
	.settings-entry:not(:first-child) {
		box-shadow: inset 0 1px 0 var(--border);
	}
	@media (hover: hover) {
		.settings-entry:hover:not(:disabled) {
			background: var(--accent-soft-on-surface, color-mix(in srgb, var(--accent) 8%, var(--surface)));
		}
	}
	.settings-entry:focus-visible {
		outline-offset: -2px;
	}
	.icon {
		flex: none;
		display: grid;
		place-items: center;
		width: 1.85rem;
		height: 1.85rem;
		border-radius: 0.5rem;
		/* (the page's color on the tone: dark on light tones, light on dark ones, in either theme) */
		color: var(--surface);
		font-weight: 700;
		font-size: 0.95rem;
	}
	.icon svg {
		width: 1.15rem;
		height: 1.15rem;
		fill: none;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.tone-muted {
		background: var(--muted);
	}
	.tone-warning {
		background: var(--warning);
	}
	.tone-positive {
		background: var(--positive);
	}
	.tone-accent {
		background: var(--accent);
		/* (the accent's own text color: e.g. black on a light gold accent) */
		color: var(--accent-text, var(--surface));
	}
	.tone-text {
		background: var(--text);
	}
	.title {
		flex: 1;
		min-width: 0;
	}
	.value {
		color: var(--muted);
		font-size: 0.9rem;
		max-width: 50%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.chevron {
		color: var(--muted);
		font-size: 1.3rem;
		line-height: 1;
	}
</style>
