<!--
	The notices (`notices`), floating at the bottom of the screen (or the top: `position`), so a
	message coming or going never shifts the page. The app's own messages (e.g. a new version, a
	backup that failed) go first, as `NoticeMessage`s in the children. A notice offering undo shows
	Undo while `undo.available` (with its keys, e.g. 'Mod+z', on a device with a keyboard).
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import NoticeMessage from './NoticeMessage.svelte';
	import { notices } from './notice-list.svelte';
	import { touchFirst } from './pointer';
	import { displayKeys } from './shortcuts.svelte';

	let {
		position = 'bottom',
		undo,
		children,
	}: {
		/** 'top': over the app's header, e.g. while the bottom of the screen is the app's (a piano) */
		position?: 'bottom' | 'top';
		/** Undo for notices offering it: shown while `available`; `keys` its shortcut, if any */
		undo?: { readonly available: boolean; readonly run: () => void; readonly keys?: string };
		children?: Snippet;
	} = $props();
</script>

<div class="notices" class:top={position === 'top'}>
	{@render children?.()}
	{#each notices.list as n (n.id)}
		<NoticeMessage error={n.error} ondismiss={() => notices.dismiss(n.id)}>
			{n.text}
			{#snippet actions()}
				{#if n.undo && undo?.available}
					<button class="link" onclick={() => undo.run()}>Undo{#if undo.keys && !touchFirst}&nbsp;<kbd>{displayKeys(undo.keys)}</kbd>{/if}</button>
				{/if}
			{/snippet}
		</NoticeMessage>
	{/each}
</div>

<style>
	.notices {
		position: fixed;
		z-index: 10;
		left: 50%;
		bottom: max(1rem, env(safe-area-inset-bottom));
		transform: translateX(-50%);
		width: min(36rem, calc(100vw - 1.5rem));
		display: grid;
		gap: 0.5rem;
		/* only the messages take clicks, not the space between them */
		pointer-events: none;
	}
	.notices.top {
		bottom: auto;
		top: max(0.25rem, env(safe-area-inset-top));
	}
</style>
