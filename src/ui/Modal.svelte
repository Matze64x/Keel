<!--
	A modal dialog: traps the focus, closes on Escape, and returns the focus where it was when it
	closes. While it's open, only shortcuts marked `inDialog` apply (`keel/ui` shortcuts; nothing to do
	for an app without any). Enter in a dropdown submits the
	dialog's form like in a text field (browsers don't do that by themselves). A held Enter doesn't
	repeat: one press, one submit (else holding it submitted once per key repeat).
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { touchFirst } from './pointer';
	import { shortcuts } from './shortcuts.svelte';

	let {
		title,
		onclose,
		wide = false,
		compact = false,
		top = false,
		closeButton = true,
		lead,
		titleHidden = false,
		style,
		children,
	}: {
		title: string;
		onclose: () => void;
		wide?: boolean;
		/** A small card (as wide as its content needs, up to 22rem), on phones too, which show the others full screen: for short menus, a name prompt, a confirmation */
		compact?: boolean;
		/** Anchored near the top instead of centered (its height may change, e.g. a menu of panes: it doesn't jump); phones show it full screen anyway */
		top?: boolean;
		/** An × next to the title (labeled "Close"), which stays on top while the dialog scrolls; default true, the apps' one way out of every dialog on a phone */
		closeButton?: boolean;
		/** Drawn at the start of the title bar, before the title (e.g. a way back: Settings' "‹ Settings" in a pane); only with the close button (`closeButton`) */
		lead?: Snippet;
		/** The title only names the dialog (for screen readers), it isn't shown (e.g. a pane that shows its own heading) */
		titleHidden?: boolean;
		/** Inline style for the dialog, e.g. CSS variables for a different accent color */
		style?: string | undefined;
		children: Snippet;
	} = $props();

	let dialog: HTMLDialogElement;
	const id = `dialog-${Math.random().toString(36).slice(2)}`;

	// closing because the component goes away (e.g. replaced by the next dialog) isn't the user
	// closing it, so `onclose` must not fire then
	let unmounting = false;

	/**
	 * Takes the focus out of the dialog before it closes. Otherwise mobile WebKit scrolled the page
	 * to the focused text field's caret, which (no longer on top) sits at the end of the page.
	 */
	function releaseFocus() {
		const focused = document.activeElement;
		if (focused instanceof HTMLElement && dialog.contains(focused)) focused.blur();
	}

	/** What had the focus when the dialog opened: the browser hands it back there on closing */
	let opener: Element | null = null;

	/**
	 * On a touch screen, after closing: the focus the browser handed back to what opened the dialog
	 * (a row's ⋯) kept a focus highlight on a phone, where focus means nothing (no keyboard). Only
	 * that one: a focus the app moves elsewhere on purpose (e.g. into a field) stays. With a keyboard
	 * the focus returning there is what's wanted.
	 */
	function dropReturnedFocus() {
		if (touchFirst && opener instanceof HTMLElement && document.activeElement === opener) opener.blur();
	}
	$effect(() => {
		const closeScope = shortcuts.openDialog();
		opener = document.activeElement;
		dialog.showModal();
		// Without a field marked `autofocus` (where data is entered), the dialog itself takes the
		// focus: browsers would focus its first control (e.g. a dropdown in Settings) on their own.
		if (!dialog.querySelector('[autofocus]')) dialog.focus();
		return () => {
			unmounting = true;
			closeScope();
			releaseFocus();
			dialog.close();
			dropReturnedFocus();
		};
	});
</script>

<dialog
	bind:this={dialog}
	{style}
	tabindex="-1"
	class:wide
	class:compact
	class:top
	aria-labelledby={id}
	oncancel={releaseFocus}
	onclose={() => {
		dropReturnedFocus();
		if (!unmounting) onclose();
	}}
	onkeydown={(event) => {
		if (event.key === 'Enter' && event.repeat) return event.preventDefault();
		const target = event.target;
		if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || !(target instanceof HTMLSelectElement)) return;
		event.preventDefault();
		target.form?.requestSubmit();
	}}
>
	{#if closeButton}
		<div class="title-bar">
			{@render lead?.()}
			<h2 {id} class:hidden={titleHidden}>{title}</h2>
			<button type="button" class="close" aria-label="Close" title={touchFirst ? 'Close' : 'Close (Esc)'} onclick={onclose}>×</button>
		</div>
	{:else}
		<h2 {id} class:hidden={titleHidden}>{title}</h2>
	{/if}
	{@render children()}
</dialog>

<style>
	dialog {
		width: min(32rem, calc(100% - 2rem));
		max-height: calc(100dvh - 2rem);
		border: 1px solid var(--border);
		border-radius: 0.75rem;
		background: var(--surface);
		color: var(--text);
		padding: 1.25rem;
		overflow: auto;
	}
	dialog.top {
		margin-block: 2rem auto;
	}
	dialog.wide {
		width: min(52rem, calc(100% - 2rem));
	}
	dialog.compact {
		width: min(22rem, calc(100% - 2rem));
	}
	dialog:focus {
		outline: none;
	}
	dialog::backdrop {
		background: rgb(0 0 0 / 0.4);
	}
	h2 {
		margin: 0 0 1rem;
		font-size: 1.2rem;
		overflow-wrap: anywhere;
	}
	.title-bar {
		position: sticky;
		top: -1.25rem;
		z-index: 1;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		margin: -1.25rem -1.25rem 1rem;
		padding: 1.25rem 1.25rem 0.5rem;
		/* (the dialog's own: a dialog drawn in another color, e.g. Settings on --bg, keeps one color) */
		background: inherit;
	}
	.title-bar h2 {
		margin: 0;
	}
	h2.hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.close {
		margin-inline-start: auto;
		flex: none;
		min-width: 2.75rem;
		min-height: 2.75rem;
		padding: 0;
		font-size: 1.5rem;
		line-height: 1;
	}
	/* phones: full screen, like a native sheet (a compact dialog stays a card) */
	@media (max-width: 40rem) {
		dialog:not(.compact) {
			width: 100%;
			max-width: 100%;
			height: 100dvh;
			max-height: 100dvh;
			margin: 0;
			border: none;
			border-radius: 0;
			padding: max(1rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) max(1rem, env(safe-area-inset-bottom))
				max(1rem, env(safe-area-inset-left));
		}
		dialog:not(.compact) .title-bar {
			top: calc(-1 * max(1rem, env(safe-area-inset-top)));
			margin: calc(-1 * max(1rem, env(safe-area-inset-top))) calc(-1 * max(1rem, env(safe-area-inset-right))) 1rem
				calc(-1 * max(1rem, env(safe-area-inset-left)));
			padding: max(1rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) 0.5rem max(1rem, env(safe-area-inset-left));
		}
	}
</style>
