<!--
	The demo app: what an app's update UI does with `keel/updates` (as in the apps' settings dialog
	and update notice; the update setting is kept in localStorage), and `keel/ui` (UiDemo).
-->
<script lang="ts">
	import { Updates } from 'keel/updates';
	import { NoticeMessage, Notices, notices } from 'keel/ui';
	import { demo } from './demo.svelte';
	import { onMount } from 'svelte';
	import { POLICY_KEY } from './policy-key';
	import ListDemo from './ListDemo.svelte';
	import { AppSection } from 'keel/settings';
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
		// (`?background`: an app that runs on hidden, as Keel's desktop app; the tests say when it may restart)
		...(new URLSearchParams(location.search).has('background') ? { background: { mayRestart: () => (window as { keelDemoMayRestart?: boolean }).keelDemoMayRestart === true } } : {}),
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
	{#if updates.release}<p>Desktop release {updates.release}</p>{/if}
	<!-- (Settings → App, as in the apps) -->
	<section aria-label="App">
		<AppSection {updates} />
	</section>
	<button onclick={() => dialog?.showModal()}>Open a dialog</button>
	<UiDemo />
	<ListDemo />
</main>

<!-- as in the apps: the app's own messages (a new version, …) first, then `notices` -->
<Notices position={demo.onTop ? 'top' : 'bottom'} undo={{ available: demo.undoAvailable, run: () => demo.undone++, keys: 'Mod+z' }}>
	{#if updates.available && !automatic && !updates.manual && !updateDismissed}
		<NoticeMessage error={!!updates.failure} ondismiss={() => (updateDismissed = true)}>
			New version available.{#if updates.failure}
				{updates.failure}{/if}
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
