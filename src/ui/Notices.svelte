<!--
	The notices (`notices`), floating at the bottom of the screen (or the top: `position`), so a
	message coming or going never shifts the page. The app's own messages (e.g. a new version, a
	backup that failed) go first, as `NoticeMessage`s in the children. A notice offering undo shows
	Undo while `undo.available` (with its keys, e.g. 'Mod+z', on a device with a keyboard).
-->
<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import NoticeMessage from './NoticeMessage.svelte';
	import { notices, type Notice } from './notice-list.svelte';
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
	/** A modal dialog is open: `notices` show in it (see below), without Undo (it would change the
	 * data under what's being edited; Undo's shortcut doesn't apply in dialogs either) */
	let inDialog = $state(false);
	/** The first notice raised since the topmost dialog opened: older ones stay outside it */
	let sinceId = $state(0);
	/** In the dialog: what was raised while it's open (an older one, e.g. "Deleted … Undo" kept 30 s,
	 * would only cover its buttons), and nothing offering Undo (it's not offered there) */
	const forDialog = (n: Notice) => n.id >= sinceId && !n.undo;
	const shownInDialog = $derived(inDialog ? notices.list.filter(forDialog) : []);
	const shownOutside = $derived(inDialog ? notices.list.filter((n) => !forDialog(n)) : notices.list);

	// While a modal <dialog> is open, the rest of the page is inert and below it (the dialog is in the
	// browser's top layer; a popover above it would stay inert too). So a second list, holding the
	// `notices` raised since it opened, moves into the topmost open dialog: fixed to the screen as
	// ever, shown above the dialog, and its buttons take clicks. Each of those goes away by itself or
	// has its Dismiss. The rest waits outside, behind the dialog, until it closes: older notices,
	// those offering Undo (not offered in a dialog: it would change the data under what's being
	// edited), and the app's own messages (the children, e.g. a new version, which stays until acted
	// on). In the dialog they could cover its buttons for good.
	// Notes: a dialog removed while the list is in it takes it along; it comes back at once. One
	// <Notices> per app (two would each want the top). A dialog with a transform, filter or contain
	// (e.g. an open animation) would make the list move with it.
	$effect(() => {
		const box = element;
		if (!box) return;
		const home = document.createComment('notices');
		box.before(home);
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
			if (target && box.parentNode !== target) sinceId = untrack(() => Math.max(0, ...notices.list.map((n) => n.id + 1)));
			if (target) {
				if (box.parentNode !== target) target.append(box);
			} else if (home.isConnected && box.previousSibling !== home) {
				home.after(box);
			}
			inDialog = box.parentNode instanceof HTMLDialogElement;
		};
		place();
		const observer = new MutationObserver((changes) => place(changes));
		observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'], childList: true });
		return () => {
			observer.disconnect();
			// (removed by Svelte already: leave it; still in a dialog: back home, or gone with the page around it)
			if (box.isConnected && box.previousSibling !== home) {
				if (home.isConnected) home.after(box);
				else box.remove();
			}
			home.remove();
		};
	});
</script>

{#snippet list(shown: readonly Notice[])}
	{#each shown as n (n.id)}
		<NoticeMessage error={n.error} ondismiss={() => notices.dismiss(n.id)}>
			{n.text}
			{#snippet actions()}
				{#if n.undo && undo?.available && !inDialog}
					<button class="link" onclick={() => undo.run()}>Undo{#if undo.keys && !touchFirst}&nbsp;<kbd>{displayKeys(undo.keys)}</kbd>{/if}</button>
				{/if}
			{/snippet}
		</NoticeMessage>
	{/each}
{/snippet}

<div class="notices" class:top={position === 'top'}>
	{@render children?.()}
	{@render list(shownOutside)}
</div>
<!-- (`notices` while a modal dialog is open: moved into it) -->
<div class="notices" class:top={position === 'top'} bind:this={element}>
	{@render list(shownInDialog)}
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
