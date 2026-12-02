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

	let element: HTMLDivElement | undefined = $state();
	/** The notices are inside an open dialog (see below): no Undo there, it would change the data
	 * under what's being edited (Undo's shortcut doesn't apply in dialogs either) */
	let inDialog = $state(false);

	// A modal <dialog> sits in the browser's top layer, above anything a z-index can lift, and makes
	// the rest of the page inert (a popover shown above it stays inert too). So while one is open, the
	// notices move into the topmost one (still fixed to the screen: shown above it, and their buttons
	// take clicks), and back to their place when it closes. A dialog removed while they're in it
	// takes them along: they come back at once. (One <Notices> per app: two would each want the top.)
	// A dialog with a transform, filter or contain (e.g. an open animation) would make them move
	// with it, relative to the dialog.
	$effect(() => {
		const notices = element;
		if (!notices) return;
		const home = document.createComment('notices');
		notices.before(home);
		/** The open modal dialogs, in the order they opened (the top layer's order; the document's can differ) */
		let opened: HTMLDialogElement[] = [];
		const isModal = (d: HTMLDialogElement) => {
			try {
				return d.matches(':modal');
			} catch {
				return true;
			}
		};
		const place = (changes: MutationRecord[] = []) => {
			const open = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].filter(isModal);
			// Only a change of `open` opens a dialog (one opened again goes on top), in the order the
			// changes happened, also several at once. Not other changes in a dialog: its content changing
			// (or the notices moving in and out) must not reorder anything, or they'd move back and forth
			// forever. Any other open dialog (e.g. one open before the notices came) goes below, in the
			// document's order.
			const justOpened = [...new Set(changes.filter((c) => c.type === 'attributes').map((c) => c.target))].filter((t): t is HTMLDialogElement => t instanceof HTMLDialogElement && open.includes(t));
			const kept = opened.filter((d) => open.includes(d) && !justOpened.includes(d));
			const others = open.filter((d) => !kept.includes(d) && !justOpened.includes(d));
			opened = [...others, ...kept, ...justOpened];
			const target = opened.at(-1);
			if (target) {
				if (notices.parentNode !== target) target.append(notices);
			} else if (home.isConnected && notices.previousSibling !== home) {
				home.after(notices);
			}
			inDialog = notices.parentNode instanceof HTMLDialogElement;
		};
		place();
		const observer = new MutationObserver((changes) => place(changes));
		observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'], childList: true });
		return () => {
			observer.disconnect();
			// (removed by Svelte already: leave it; still in a dialog: back home, or gone with the page around it)
			if (notices.isConnected && notices.previousSibling !== home) {
				if (home.isConnected) home.after(notices);
				else notices.remove();
			}
			home.remove();
		};
	});
</script>

<div class="notices" class:top={position === 'top'} bind:this={element}>
	{@render children?.()}
	{#each notices.list as n (n.id)}
		<NoticeMessage error={n.error} ondismiss={() => notices.dismiss(n.id)}>
			{n.text}
			{#snippet actions()}
				{#if n.undo && undo?.available && !inDialog}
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
