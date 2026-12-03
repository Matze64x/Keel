<!--
	The app's top bar, the same in every app: the app's name, its tabs, then its tools (`tools`: the
	sync switch, buttons of the screen), the keyboard shortcuts' "?" (with `onhelp`; not on touch
	screens, where the ? key still opens them) and the Settings gear, at the far right. Sticky, on
	--surface. On phones (up to 40rem) the tabs get a row of their own; `focus` hides that row (a
	screen that fills the phone: a game, a lesson).

	`title` is the app's name, or a snippet in its place (e.g. a page bar for a screen of its own).
	`height` (bindable) is the bar's height, for screens that size themselves to what's left.
-->
<script lang="ts" module>
	export interface Tab {
		id: string;
		label: string;
		/** a count (e.g. things due) shown next to the label, or a text like '4+'; 0, '' or absent: none */
		badge?: number | string;
		/** what the count counts, for screen readers (e.g. 'due': "Manage, 4 due") */
		badgeLabel?: string;
		/** the tab's keyboard shortcut, for the tooltip (e.g. 'g t') */
		keys?: string;
	}
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	import { touchFirst } from './pointer';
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
					title={tab.keys ? displayKeys(tab.keys) : undefined}
					onclick={() => ontab?.(tab.id)}
					>{tab.label}{#if tab.badge}<span class="badge" aria-hidden="true">{tab.badge}</span><span class="visually-hidden">, {tab.badge}{tab.badgeLabel ? ` ${tab.badgeLabel}` : ''}</span>{/if}</button
				>
			{/each}
		</nav>
	{/if}
	<div class="tools">
		{@render tools?.()}
		{#if onhelp && !touchFirst}<button type="button" class="icon" aria-label="Keyboard shortcuts" title="?" onclick={onhelp}>?</button>{/if}
		<button type="button" class="icon" aria-label="Settings" title={settingsKeys ? `Settings (${displayKeys(settingsKeys)})` : 'Settings'} onclick={onsettings}>
			<svg viewBox="0 0 24 24" aria-hidden="true"
				><path
					fill="currentColor"
					d="M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.84a.5.5 0 0 0-.49.42l-.36 2.54c-.59.24-1.13.56-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.67 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.12.22.39.3.6.22l2.39-.96c.5.38 1.04.7 1.63.94l.36 2.54c.05.24.25.42.49.42h3.84c.24 0 .44-.18.49-.42l.36-2.54c.59-.24 1.13-.56 1.63-.94l2.39.96c.22.08.48 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64zM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7"
				/></svg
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
	.visually-hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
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
		}
		header.focus,
		header.no-tabs {
			grid-template-areas: 'title tools';
		}
		header.focus nav {
			display: none;
		}
		.tab {
			padding: 0.45rem 0.6rem;
		}
	}
</style>
