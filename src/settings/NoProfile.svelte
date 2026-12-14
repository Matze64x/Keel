<!--
	Shown in place of the app's content while there's no profile (`workspace.hasProfile` false: a new
	install, or every profile was deleted): data is always kept in a profile, so the user makes one,
	or syncs with another device, which brings its profiles (Settings stays reachable for that).

	The app: `{#if workspace.hasProfile} …its content… {:else} <NoProfile {workspace} /> {/if}`.
-->
<script lang="ts">
	import { attempt } from '../ui/attempt';

	let { workspace }: { workspace: { createProfile(name: string): Promise<string> } } = $props();

	let name = $state('');
	let making = $state(false);
	let failure = $state<string | null>(null);

	function make(event: SubmitEvent) {
		event.preventDefault();
		if (making) return;
		making = true;
		failure = null;
		void attempt(
			(text) => (failure = text),
			async () => {
				try {
					await workspace.createProfile(name);
				} finally {
					making = false;
				}
			},
		);
	}
</script>

<section class="no-profile" aria-labelledby="no-profile-title">
	<h2 id="no-profile-title">New profile</h2>
	<form onsubmit={make}>
		<label for="no-profile-name">Name</label>
		<!-- svelte-ignore a11y_autofocus -->
		<input id="no-profile-name" type="text" autocomplete="off" maxlength="64" autofocus bind:value={name} />
		<button type="submit" class="primary" disabled={name.trim() === '' || making}>Make</button>
	</form>
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
	<p class="muted">Or sync with another device to get its profiles.</p>
</section>

<style>
	.no-profile {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.75rem;
		box-sizing: border-box;
		width: 100%;
		max-width: 24rem;
		margin: 3rem auto;
		padding: 0 1rem;
	}
	h2 {
		margin: 0;
		font-size: 1.25rem;
	}
	form {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	form input {
		flex: 1;
		min-width: 0;
	}
	label {
		color: var(--muted);
	}
	p {
		margin: 0;
	}
</style>
