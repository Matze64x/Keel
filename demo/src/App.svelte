<!--
	The demo app: what an app's update UI does with `keel/updates` (as in the apps' settings dialog
	and update notice; the update setting is kept in localStorage), and `keel/ui` (UiDemo).
-->
<script lang="ts">
	import { APP_VERSION, Updates } from 'keel/updates';
	import { NoticeMessage, Notices, notices } from 'keel/ui';
	import { demo } from './demo.svelte';
	import { onMount } from 'svelte';
	import { POLICY_KEY } from './policy-key';
	import ListDemo from './ListDemo.svelte';
	import UiDemo from './UiDemo.svelte';

	const SETTING_KEY = 'keel-demo-updates';
	let automatic = $state(localStorage.getItem(SETTING_KEY) !== 'ask');
	const updates = new Updates({
		policyKey: POLICY_KEY,
		isAutomatic: () => automatic,
		setAutomatic: (auto) => {
			automatic = auto;
			localStorage.setItem(SETTING_KEY, auto ? 'auto' : 'ask');
		},
	});
	let dialog: HTMLDialogElement | undefined = $state();
	let updateDismissed = $state(false);

	onMount(() => {
		// (the app's `settled`, e.g. its workspace's settled() and flushBackup(); here it only tells the tests)
		const stop = updates.start(async () => void window.dispatchEvent(new Event('keel-demo-settled')));
		return () => void stop.then((f) => f());
	});
</script>

<!-- sticky, as in the apps: SelectableList keeps the selection below it -->
<header>
	<h1>Keel demo</h1>
</header>

<main>
	<p>Version {APP_VERSION}</p>
	{#if updates.release}<p>Desktop release {updates.release}</p>{/if}
	{#if updates.supported}
		<p>
			{#if updates.available && updates.manual}
				<!-- (a portable copy: the new version is downloaded by hand) -->
				<button onclick={() => void updates.apply()}>Download</button>
				<span>Version {updates.newVersion} available.</span>
			{:else if updates.available}
				<button disabled={updates.busy} onclick={() => void updates.apply()}>{updates.updating ? 'Updating…' : 'Update'}</button>
				<span>New version available.</span>
			{:else}
				<button disabled={updates.busy} onclick={() => void updates.check()}>Check for updates</button>
				{#if updates.checked !== null && !updates.busy}<span>Up to date.</span>{/if}
			{/if}
		</p>
		{#if updates.failure}<p role="alert">{updates.failure}</p>{/if}
		<!-- (a portable copy never updates itself: no setting) -->
		<fieldset hidden={updates.manual}>
			<legend>Updates</legend>
			<label><input type="radio" name="updates" checked={automatic} onchange={() => void updates.setAutomatic(true)} /> Automatic</label>
			<label><input type="radio" name="updates" checked={!automatic} onchange={() => void updates.setAutomatic(false)} /> Manual</label>
		</fieldset>
	{/if}
	<button onclick={() => dialog?.showModal()}>Open a dialog</button>
	<UiDemo />
	<ListDemo />
</main>

<!-- as in the apps: the app's own messages (a new version, …) first, then `notices` -->
<Notices position={demo.onTop ? 'top' : 'bottom'} undo={{ available: demo.undoAvailable, run: () => demo.undone++, keys: 'Mod+z' }}>
	{#if updates.available && !automatic && !updates.manual && !updateDismissed}
		<NoticeMessage ondismiss={() => (updateDismissed = true)}>
			New version available.
			{#snippet actions()}<button class="link" onclick={() => void updates.apply()}>Update</button>{/snippet}
		</NoticeMessage>
	{/if}
	{#if demo.appMessage}
		<NoticeMessage ondismiss={() => (demo.appMessage = false)}>
			An app's own message.
			{#snippet actions()}<button class="link" onclick={() => notices.info('Acted')}>Act</button>{/snippet}
		</NoticeMessage>
	{/if}
</Notices>

<dialog bind:this={dialog} aria-label="A dialog">
	<p>Something being edited.</p>
	<button onclick={() => dialog?.close()}>Close</button>
</dialog>

<style>
	header {
		position: sticky;
		top: 0;
		z-index: 5;
		background: var(--surface);
		border-bottom: 1px solid var(--border);
		padding: 0 1rem;
	}
	h1 {
		margin: 0.5rem 0;
		font-size: 1.3rem;
	}
</style>
