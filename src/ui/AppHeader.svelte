<!--
	The app's top bar, the same in every app: the app's name, its tabs, then its tools (`tools`: the
	sync switch, buttons of the screen), the keyboard shortcuts' "?" (with `onhelp`; not on touch
	screens or below 40rem, where the ? key still opens them) and the Settings gear, at the far right. Sticky, on
	--surface. On phones (up to 40rem) the tabs get a row of their own; `focus` hides that row (a
	screen that fills the phone: a game, a lesson), and on a phone held sideways (a touch screen at
	most 32rem high) the whole bar: the screen's own ‹ (PageBar) is the way back, and `height` reads 0.

	`title` is the app's name, or a snippet in its place (e.g. a page bar for a screen of its own).
	`height` (bindable) is the bar's height, for screens that size themselves to what's left.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { touchFirst } from './pointer';
	import type { Tab } from './tab';
	import { displayKeys } from './shortcuts.svelte';

	let {
		title,
		tabs = [],
		current,
		ontab,
		focus = false,
		tools,
		onhelp,
		onsettings,
		settingsKeys,
		height = $bindable(0),
	}: {
		title: string | Snippet;
		tabs?: readonly Tab[];
		current?: string;
		ontab?: (id: string) => void;
		focus?: boolean;
		tools?: Snippet;
		onhelp?: () => void;
		onsettings: () => void;
		/** the shortcut that opens Settings (e.g. 'Mod+,'), for the tooltip */
		settingsKeys?: string;
		height?: number;
	} = $props();
</script>

<header class="app-header" class:focus class:no-tabs={tabs.length === 0} bind:offsetHeight={height}>
	<div class="title">
		{#if typeof title === 'string'}<h1>{title}</h1>{:else}{@render title()}{/if}
	</div>
	{#if tabs.length > 0}
		<nav aria-label="Sections">
			{#each tabs as tab (tab.id)}
				<button
					type="button"
					class="tab"
					aria-current={current === tab.id ? 'page' : undefined}
					aria-label={tab.badge ? `${tab.label}, ${tab.badge}${tab.badgeLabel ? ` ${tab.badgeLabel}` : ''}` : undefined}
					title={tab.keys ? displayKeys(tab.keys) : undefined}
					onclick={() => ontab?.(tab.id)}
					>{tab.label}{#if tab.badge}<span class="badge" aria-hidden="true">{tab.badge}</span>{/if}</button
				>
			{/each}
		</nav>
	{/if}
	<div class="tools">
		{@render tools?.()}
		{#if onhelp && !touchFirst}<button type="button" class="icon help" aria-label="Keyboard shortcuts" title="?" onclick={onhelp}>?</button>{/if}
		<button type="button" class="icon" aria-label="Settings" title={settingsKeys ? `Settings (${displayKeys(settingsKeys)})` : 'Settings'} onclick={onsettings}>
			<svg viewBox="0 0 24 24" aria-hidden="true"
				><path fill="currentColor" fill-rule="evenodd" d="M19.23 9.65 L21.77 9.86 L21.77 14.14 L19.23 14.35 L18.77 15.45 L20.42 17.39 L17.39 20.42 L15.45 18.77 L14.35 19.23 L14.14 21.77 L9.86 21.77 L9.65 19.23 L8.55 18.77 L6.61 20.42 L3.58 17.39 L5.23 15.45 L4.77 14.35 L2.23 14.14 L2.23 9.86 L4.77 9.65 L5.23 8.55 L3.58 6.61 L6.61 3.58 L8.55 5.23 L9.65 4.77 L9.86 2.23 L14.14 2.23 L14.35 4.77 L15.45 5.23 L17.39 3.58 L20.42 6.61 L18.77 8.55ZM15.2 12a3.2 3.2 0 1 0 -6.4 0a3.2 3.2 0 1 0 6.4 0Z" /></svg
			>
		</button>
	</div>
</header>

<style>
	header {
		position: sticky;
		top: 0;
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		grid-template-areas: 'title nav tools';
		column-gap: 1.25rem;
		row-gap: 0.5rem;
		align-items: center;
		padding: max(0.75rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) 0.75rem max(1rem, env(safe-area-inset-left));
		background: var(--surface);
		border-bottom: 1px solid var(--border);
		z-index: 1;
	}
	.title {
		grid-area: title;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
	}
	h1 {
		margin: 0;
		font-size: 1.25rem;
		font-weight: 700;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	nav {
		grid-area: nav;
		display: flex;
		gap: 0.25rem;
		overflow-x: auto;
	}
	.tools {
		grid-area: tools;
		justify-self: end;
		display: flex;
		gap: 0.4rem;
		align-items: center;
	}
	.tab {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		border: none;
		border-radius: 0.5rem;
		background: none;
		color: var(--muted);
		min-height: var(--tap);
		padding: 0.45rem 0.75rem;
		white-space: nowrap;
	}
	.tab[aria-current='page'] {
		color: var(--text);
		background: var(--accent-soft);
		font-weight: 600;
	}
	.badge {
		min-width: 1.25rem;
		padding: 0 0.35rem;
		border-radius: 999px;
		background: var(--accent);
		color: var(--accent-text);
		font-size: 0.75rem;
		font-weight: 600;
		line-height: 1.25rem;
		text-align: center;
	}
	/* (framed, so it's clear they can be clicked or tapped) */
	.icon {
		display: grid;
		place-items: center;
		min-width: var(--tap);
		min-height: var(--tap);
		padding: 0;
		color: var(--muted);
	}
	@media (hover: hover) {
		.tab:hover:not([aria-current='page']),
		.icon:hover {
			color: var(--text);
		}
	}
	svg {
		width: 1.15rem;
		height: 1.15rem;
	}
	@media (max-width: 40rem) {
		header {
			grid-template-columns: minmax(0, 1fr) auto;
			grid-template-areas: 'title tools' 'nav nav';
			/* (the name next to the tools: room for both) */
			column-gap: 0.5rem;
		}
		header.focus,
		header.no-tabs {
			grid-template-areas: 'title tools';
		}
		header.focus nav {
			display: none;
		}
		/* (a narrow window: the name and the tools come first; ? still opens the help) */
		.help {
			display: none;
		}
		.tab {
			padding: 0.45rem 0.6rem;
		}
	}
	/* (a phone held sideways: a focused screen gets all of its little height; not a short desktop
	   window, which keeps its Settings) */
	@media (hover: none) and (pointer: coarse) and (orientation: landscape) and (max-height: 32rem) {
		header.focus {
			display: none;
		}
	}
</style>
