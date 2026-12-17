<!--
	The app's "New version available" notice (inside `Notices`), the same in every app: shown while a
	new version is out and updates wait for "Update" (not automatic, not a desktop copy that only
	downloads), until dismissed (for this start) or `hidden` (e.g. while the app's settings, which
	offer Update too, are open). Update installs it; a failed update says why here.
-->
<script lang="ts">
	import type { Updates } from '../updates/updates.svelte';
	import NoticeMessage from './NoticeMessage.svelte';

	let { updates, hidden = false }: { updates: Updates; hidden?: boolean } = $props();
	let dismissed = $state(false);
</script>

{#if updates.available && !updates.manual && !updates.automatic && !dismissed && !hidden}
	<NoticeMessage error={!!updates.failure} ondismiss={() => (dismissed = true)}>
		New version available.{#if updates.failure}
			{updates.failure}{/if}
		{#snippet actions()}
			<button class="link" disabled={updates.busy} onclick={() => void updates.apply()}>{updates.updating ? 'Updating…' : 'Update'}</button>
		{/snippet}
	</NoticeMessage>
{/if}
