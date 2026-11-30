<!--
	One message among the notices (`Notices`): its text, optional actions (buttons with class "link"
	look like links), and × to dismiss it. An error is an alert, anything else a status.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';

	let { error = false, ondismiss, children, actions }: { error?: boolean; ondismiss: () => void; children: Snippet; actions?: Snippet } = $props();
</script>

<p class="notice" class:error role={error ? 'alert' : 'status'}>
	<span>{@render children()}</span>
	{@render actions?.()}
	<button class="dismiss" aria-label="Dismiss" title="Dismiss" onclick={ondismiss}>×</button>
</p>

<style>
	.notice {
		pointer-events: auto;
		margin: 0;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.5rem 0.5rem 0.9rem;
		border-radius: 0.5rem;
		background: var(--surface);
		border: 1px solid var(--border);
		box-shadow: 0 0.25rem 1rem rgb(0 0 0 / 0.18);
	}
	.notice > span {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.notice.error {
		border-color: var(--negative);
		color: var(--negative);
	}
	.notice :global(.link) {
		border: none;
		background: none;
		color: var(--accent);
		font-weight: 600;
		min-height: 0;
		padding: 0 0.4rem;
	}
	.dismiss {
		flex: none;
		min-height: 0;
		min-width: var(--tap, 2.25rem);
		align-self: stretch;
		padding: 0 0.5rem;
		border: none;
		background: none;
		color: var(--muted);
		font-size: 1.2rem;
		line-height: 1.5;
	}
</style>
