<!--
	Settings → App, the same in every app: the version, the update controls (Check for updates /
	Update / Download, and the Updates choice where the app updates itself), Copy log, the
	open-source licenses, and the log to read (collapsed). SettingsDialog shows it as its last section; on its own, the app writes the heading.

	`updates`: the app's Updates (keel/updates); the log is keel/log's.
-->
<script lang="ts">
	import { log } from '../log';
	import OpenSourceLicenses from '../ui/OpenSourceLicenses.svelte';
	import LogView from './LogView.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import { notices } from '../ui/notice-list.svelte';
	import { APP_VERSION, type Updates } from '../updates/updates.svelte';

	let { updates }: { updates: Updates } = $props();

	// (copy() right in the tap, before any await: Safari allows the clipboard only then)
	async function copyLog() {
		if (await log.copy()) notices.info('Log copied. Paste it into a message.');
		else notices.error('Can’t copy the log here.');
	}
</script>

<div class="app-section">
	<div class="card">
		<p class="version"><span class="muted">Version</span> {APP_VERSION}</p>
		{#if updates.supported}
			<div class="row">
				{#if updates.available && updates.manual}
					<button type="button" class="primary" disabled={updates.busy} onclick={() => void updates.apply()}>Download</button>
					<span class="muted">Version {updates.newVersion} available.</span>
				{:else if updates.available}
					<button type="button" class="primary" disabled={updates.busy} onclick={() => void updates.apply()}>{updates.updating ? 'Updating…' : 'Update'}</button>
					<span class="muted">New version available.</span>
				{:else}
					<button type="button" disabled={updates.busy} onclick={() => void updates.check()}>Check for updates</button>
					{#if updates.checked !== null && !updates.busy}<span class="muted">Up to date.</span>{/if}
				{/if}
			</div>
			{#if updates.failure}<p class="error" role="alert">{updates.failure}</p>{/if}
			<!-- (a portable desktop copy never updates itself: no choice) -->
			{#if !updates.manual}
				<div class="choice">
					<span class="label">Updates</span>
					<Segmented
						label="Updates"
						options={[
							{ value: 'auto', label: 'Automatic' },
							{ value: 'ask', label: 'Manual' },
						]}
						bind:value={() => (updates.automatic ? 'auto' : 'ask'), (v) => void updates.setAutomatic(v === 'auto')}
					/>
					<p class="muted small">On this device only.</p>
				</div>
			{/if}
		{/if}
	</div>
	<div class="card">
		<div class="button-row">
			<button type="button" onclick={() => void copyLog()}>Copy log</button>
			<OpenSourceLicenses />
		</div>
		<LogView />
	</div>
</div>

<style>
	.app-section {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.75rem;
	}
	.card {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.75rem;
		padding: 0.9rem 1rem;
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 0.75rem;
	}
	/* (the log, when opened, takes the card's width) */
	.card > :global(:last-child) {
		align-self: stretch;
	}
	p {
		margin: 0;
	}
	.muted {
		color: var(--muted);
	}
	.version {
		font-variant-numeric: tabular-nums;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem 0.75rem;
	}
	.choice {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.35rem;
	}
	.label {
		color: var(--muted);
	}
	.small {
		font-size: 0.85rem;
	}
	.error {
		color: var(--negative);
	}
</style>
