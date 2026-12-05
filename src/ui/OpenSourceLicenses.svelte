<!--
	Settings → App: "Open-source licenses", the app's third-party notices (public/third-party-notices.txt,
	written by `keel-licenses`) in a dialog. Distributing the app requires shipping them; this shows
	them in the app itself, on the phone as on the PC.
-->
<script lang="ts">
	import Modal from './Modal.svelte';

	let open = $state(false);
	let text = $state<string | null>(null);
	let failed = $state(false);

	async function show() {
		open = true;
		if (text !== null) return;
		failed = false;
		try {
			const response = await fetch(`${import.meta.env.BASE_URL}third-party-notices.txt`);
			const body = response.ok ? await response.text() : '';
			// (a missing file can come back as the app's page: a dev server's fallback)
			if (!body.startsWith('Third-party software')) throw new Error(String(response.status));
			text = body;
		} catch {
			failed = true;
		}
	}
</script>

<button type="button" onclick={() => void show()}>Open-source licenses</button>

{#if open}
	<Modal title="Open-source licenses" wide onclose={() => (open = false)}>
		{#if text !== null}
			<pre class="copyable">{text}</pre>
		{:else if failed}
			<p class="error" role="alert">The list can't be loaded right now.</p>
		{:else}
			<p class="muted">Loading…</p>
		{/if}
	</Modal>
{/if}

<style>
	pre {
		margin: 0;
		font: 0.75rem/1.4 ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.error {
		color: var(--negative);
	}
</style>
