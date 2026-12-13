<!--
	Settings → Keel in the background: closing the window keeps Keel running in the tray (so it goes
	on syncing for the apps that let it), Connect when Keel starts, and Start with the PC (hidden, in
	the background, connected). Keel's own choices (keel-app.json; the autostart entry is the system's).
-->
<script lang="ts">
	import { invoke } from '@tauri-apps/api/core';
	import { errorMessage } from 'keel/ui';

	interface BackgroundView {
		readonly background: boolean;
		readonly connect: boolean;
		readonly autostart: boolean;
	}

	let view = $state<BackgroundView | null>(null);
	let failure = $state<string | null>(null);

	void invoke<BackgroundView>('keel_background').then(
		(v) => (view = v),
		(e: unknown) => (failure = errorMessage(e)),
	);

	async function set(command: string, on: boolean) {
		failure = null;
		try {
			view = await invoke<BackgroundView>(command, { on });
		} catch (e) {
			failure = errorMessage(e);
			// (drawn again from what's saved)
			view = await invoke<BackgroundView>('keel_background').catch(() => view);
		}
	}
</script>

<section class="background" aria-labelledby="background-heading">
	<h3 id="background-heading">In the background</h3>
	{#if view}
		{#key view}
			<label><input type="checkbox" checked={view.background} onchange={(e) => void set('keel_set_background', e.currentTarget.checked)} /> Keep running when the window is closed (in the tray)</label>
			<label><input type="checkbox" checked={view.connect} onchange={(e) => void set('keel_set_connect_at_start', e.currentTarget.checked)} /> Connect when Keel starts</label>
			<label><input type="checkbox" checked={view.autostart} onchange={(e) => void set('keel_set_autostart', e.currentTarget.checked)} /> Start with the PC (in the background, connected)</label>
		{/key}
		<p class="muted small">Keel syncs for the apps that let it only while it runs and Connect is on. Where no tray icon shows (e.g. GNOME without an AppIndicator extension), starting Keel again shows its window.</p>
	{/if}
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
</section>

<style>
	.background {
		display: grid;
		gap: 0.5rem;
	}
	h3 {
		margin: 0;
		font-size: 1.1rem;
	}
	label {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	p {
		margin: 0;
	}
	.muted {
		color: var(--muted);
	}
	.small {
		font-size: 0.85rem;
	}
	.error {
		color: var(--negative);
	}
</style>
