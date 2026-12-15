<!--
	A side panel over the right part of the window (a modal <dialog>: the focus stays in it, Escape
	or a click beside it closes it): a cell's or a device's settings, the board stays visible.
	`subtitle` above the title (e.g. the device), `badges` under it, the content in cards.
-->
<script lang="ts">
	import { onMount, type Snippet } from 'svelte';

	let { title, subtitle = '', onclose, badges, children }: { title: string; subtitle?: string; onclose: () => void; badges?: Snippet; children: Snippet } = $props();

	let dialog: HTMLDialogElement;
	const id = `panel-${Math.random().toString(36).slice(2)}`;
	// (going away because another panel replaces it isn't the user closing it)
	let leaving = false;
	/** Where the last press started: only a press and release both beside the panel close it (not a drag out of a text field) */
	let pressedOutside = false;

	onMount(() => {
		dialog.showModal();
		return () => {
			leaving = true;
			dialog.close();
		};
	});
</script>

<dialog
	bind:this={dialog}
	class="panel"
	aria-labelledby={id}
	onclose={() => !leaving && onclose()}
	onpointerdown={(e) => (pressedOutside = e.target === dialog)}
	onclick={(e) => {
		// (a click on the backdrop lands on the dialog itself)
		if (e.target === dialog && pressedOutside) dialog.close();
		pressedOutside = false;
	}}
>
	<div class="inner">
		<header>
			<div class="titles">
				{#if subtitle}<div class="subtitle">{subtitle}</div>{/if}
				<h2 {id}>{title}</h2>
				{#if badges}<div class="badges">{@render badges()}</div>{/if}
			</div>
			<button type="button" class="close" aria-label="Close" onclick={() => dialog.close()}>
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
			</button>
		</header>
		<div class="body">{@render children()}</div>
	</div>
</dialog>

<style>
	.panel {
		margin: 0 0 0 auto;
		padding: 0;
		border: none;
		border-left: 1px solid var(--border);
		width: min(28rem, 100vw);
		max-width: 100vw;
		height: 100vh;
		max-height: 100vh;
		background: var(--bg);
		color: var(--text);
		box-shadow: -8px 0 24px rgb(15 23 42 / 0.12);
	}
	.panel::backdrop {
		background: rgb(15 23 42 / 0.2);
	}
	.inner {
		display: flex;
		flex-direction: column;
		height: 100%;
	}
	header {
		display: flex;
		align-items: flex-start;
		gap: 0.75rem;
		padding: 1rem 1.25rem;
		background: var(--surface);
		border-bottom: 1px solid var(--border);
	}
	.titles {
		flex: 1;
		min-width: 0;
	}
	.subtitle {
		font-size: 0.8rem;
		color: var(--muted);
	}
	h2 {
		margin: 0;
		font-size: 1.15rem;
		overflow-wrap: anywhere;
	}
	.badges {
		display: flex;
		flex-wrap: wrap;
		gap: 0.35rem;
		margin-top: 0.4rem;
	}
	.close {
		flex: none;
		width: 2rem;
		height: 2rem;
		min-height: 2rem;
		padding: 0;
		display: grid;
		place-items: center;
		border: none;
		box-shadow: none;
		background: transparent;
		color: var(--muted);
	}
	.close svg {
		width: 1.1rem;
		height: 1.1rem;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linecap: round;
		fill: none;
	}
	.body {
		flex: 1;
		overflow: auto;
		padding: 1rem 1.25rem 1.5rem;
		display: flex;
		flex-direction: column;
		gap: 0.9rem;
	}
</style>
