<!--
	Keel's desktop app: every app installed on this PC with this PC's name in it and the phones and
	PCs it's paired with. A device can be removed here while its app is closed (the app holds a lock
	while it runs). Portable copies aren't listed.
-->
<script lang="ts">
	import { AppSection } from 'keel/settings';
	import { AppHeader, EmptyState, errorMessage, Modal, ThemeSetting } from 'keel/ui';
	import { forget, listApps, type Device, type InstalledApp } from './apps';
	import { settings } from './settings.svelte';
	import { updates } from './updates.svelte';

	let apps = $state<readonly InstalledApp[] | null>(null);
	let loadError = $state<string | null>(null);
	/** Why the last change failed, by app */
	let failures = $state<Record<string, string>>({});
	/** The device whose removal waits for a second click (`<app>/<kind>/<id>`) */
	let confirming = $state<string | null>(null);
	let settingsOpen = $state(false);

	/** The latest load: an earlier one finishing later doesn't overwrite it */
	let loads = 0;

	/** Loads the list anew; what was shown before (a failure, a removal waiting for its second click) no longer applies */
	async function load() {
		const n = ++loads;
		confirming = null;
		failures = {};
		try {
			const loaded = await listApps();
			if (n !== loads) return;
			apps = loaded;
			loadError = null;
		} catch (e) {
			if (n === loads) loadError = errorMessage(e);
		}
	}

	void load();

	// new versions from Keel's releases (automatic, or "Update" below; nothing to save first)
	$effect(() => {
		const stop = updates.start(async () => {});
		return () => void stop.then((f) => f());
	});

	async function remove(app: InstalledApp, kind: 'phone' | 'pc', device: Device) {
		const key = `${app.identifier}/${kind}/${device.id}`;
		if (confirming !== key) return void (confirming = key);
		confirming = null;
		let failure: string | null = null;
		try {
			await forget(app.identifier, kind, device.id);
		} catch (e) {
			failure = errorMessage(e);
		}
		await load();
		if (failure) failures = { ...failures, [app.identifier]: failure };
	}

	const pairedOn = (ms: number) => new Date(ms).toLocaleDateString();

	const STATE: Record<InstalledApp['state'], string> = {
		closed: 'Closed',
		running: 'Open: close it to change its devices here',
		unknown: 'Update it and open it once to change its devices here',
	};
</script>

<!-- (an app may have been opened or closed meanwhile) -->
<svelte:window onfocus={() => void load()} />

<AppHeader title="Keel" onsettings={() => (settingsOpen = true)}>
	{#snippet tools()}<button type="button" onclick={() => void load()}>Refresh</button>{/snippet}
</AppHeader>

<main>
	{#if updates.available && !updates.manual && settings.updates === 'ask'}
		<p class="update" role="status">
			Version {updates.newVersion} available.
			<button type="button" disabled={updates.busy} onclick={() => void updates.apply()}>{updates.updating ? 'Updating…' : 'Update'}</button>
		</p>
	{/if}
	{#if loadError}
		<p class="error" role="alert">{loadError}</p>
	{:else if apps === null}
		<p class="muted">Loading…</p>
	{:else if apps.length === 0}
		<EmptyState text="None of the apps is installed on this PC." />
	{:else}
		{#each apps as app (app.identifier)}
			<section class="app" aria-labelledby="app-{app.identifier}">
				<header>
					<h2 id="app-{app.identifier}">{app.name}</h2>
					<span class="state" class:open={app.state !== 'closed'}>{STATE[app.state]}</span>
				</header>
				{#if app.error}
					<p class="error">{app.error}</p>
				{:else if app.deviceName === null}
					<p class="muted">Not synced yet.</p>
				{:else}
					<p class="muted">This PC is “{app.deviceName}” there.</p>
					{#each [{ kind: 'phone' as const, title: 'Phones', list: app.phones }, { kind: 'pc' as const, title: 'PCs', list: app.pcs }] as group (group.kind)}
						<h3>{group.title}</h3>
						{#if group.list.length === 0}
							<p class="muted">None paired.</p>
						{:else}
							<ul aria-label="{app.name}: {group.title}">
								{#each group.list as device (device.id)}
									{@const key = `${app.identifier}/${group.kind}/${device.id}`}
									<li>
										<span class="name">{device.name} <span class="paired">paired {pairedOn(device.pairedAt)}</span></span>
										<button type="button" class:danger={confirming === key} disabled={app.state !== 'closed'} onclick={() => void remove(app, group.kind, device)}
											>{confirming === key ? 'Remove for good' : 'Remove'}</button
										>
									</li>
								{/each}
							</ul>
						{/if}
					{/each}
				{/if}
				{#if failures[app.identifier]}<p class="error" role="alert">{failures[app.identifier]}</p>{/if}
			</section>
		{/each}
	{/if}
</main>

{#if settingsOpen}
	<Modal title="Settings" onclose={() => (settingsOpen = false)}>
		<div class="settings">
			<ThemeSetting bind:value={settings.theme} />
			<AppSection {updates} />
		</div>
	</Modal>
{/if}

<style>
	main {
		max-width: 48rem;
		margin: 0 auto;
		padding: 1rem;
		display: grid;
		gap: 1rem;
	}
	.app {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 0.5rem;
		padding: 0.75rem 1rem;
		display: grid;
		gap: 0.4rem;
	}
	.app header {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.25rem 0.75rem;
	}
	h2 {
		margin: 0;
		font-size: 1.15rem;
	}
	h3 {
		margin: 0.4rem 0 0;
		font-size: 1rem;
	}
	.settings {
		display: grid;
		gap: 1rem;
	}
	.update {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}
	.paired {
		color: var(--muted);
		font-size: 0.85rem;
	}
	.state {
		color: var(--muted);
		font-size: 0.85rem;
	}
	.state.open {
		color: var(--warning);
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.35rem;
	}
	li {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	p {
		margin: 0;
	}
	.muted {
		color: var(--muted);
	}
	.error {
		color: var(--negative);
	}
	button.danger {
		border-color: var(--negative);
		color: var(--negative);
	}
</style>
