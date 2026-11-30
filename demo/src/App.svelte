<!--
	The demo app: what an app's update UI does with `keel/updates` (as in the apps' settings dialog
	and update notice; the update setting is kept in localStorage), and `keel/ui` (UiDemo).
-->
<script lang="ts">
	import { APP_VERSION, Updates } from 'keel/updates';
	import { onMount } from 'svelte';
	import { POLICY_KEY } from './policy-key';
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

	onMount(() => {
		const stop = updates.start(async () => {});
		return () => void stop.then((f) => f());
	});
</script>

<main>
	<h1>Keel demo</h1>
	<p>Version {APP_VERSION}</p>
	{#if updates.supported}
		<p>
			{#if updates.available}
				<button disabled={updates.busy} onclick={() => void updates.apply()}>{updates.updating ? 'Updating…' : 'Update'}</button>
				<span>New version available.</span>
			{:else}
				<button disabled={updates.busy} onclick={() => void updates.check()}>Check for updates</button>
				{#if updates.checked !== null && !updates.busy}<span>Up to date.</span>{/if}
			{/if}
		</p>
		{#if updates.failure}<p role="alert">{updates.failure}</p>{/if}
		<fieldset>
			<legend>Updates</legend>
			<label><input type="radio" name="updates" checked={automatic} onchange={() => void updates.setAutomatic(true)} /> Automatic</label>
			<label><input type="radio" name="updates" checked={!automatic} onchange={() => void updates.setAutomatic(false)} /> Manual</label>
		</fieldset>
	{/if}
	<button onclick={() => dialog?.showModal()}>Open a dialog</button>
	<UiDemo />
	{#if updates.available && !automatic}
		<p role="status">New version available. <button onclick={() => void updates.apply()}>Update</button></p>
	{/if}
</main>

<dialog bind:this={dialog} aria-label="A dialog">
	<p>Something being edited.</p>
	<button onclick={() => dialog?.close()}>Close</button>
</dialog>
