<!--
	The banner after an import: "Imported." with Undo import, for as long as the import can be undone
	(keel/workspace: until the next change, also after a restart). Dismissing it keeps the import
	(`keepImport`: no longer undoable), so it doesn't come back. Not a button in Settings: it shows
	where the user is, right after importing. Put it among `<Notices>`' children (the app's own
	messages: they wait behind an open dialog, so it shows when Settings closes).

	`workspace`: the app's Workspace (only these members are used, so keel/ui needs no keel/workspace).
-->
<script lang="ts">
	import NoticeMessage from './NoticeMessage.svelte';
	import { attempt } from './attempt';
	import { showError } from './notice-list.svelte';

	let { workspace }: { workspace: { readonly canUndoImport: boolean; undoImport(): Promise<void>; keepImport(): Promise<void> } } = $props();

	let busy = $state(false);

	async function run(action: () => Promise<void>) {
		busy = true;
		await attempt(showError, action);
		busy = false;
	}
</script>

{#if workspace.canUndoImport}
	<NoticeMessage ondismiss={() => void run(() => workspace.keepImport())}>
		Imported.
		{#snippet actions()}<button type="button" class="link" disabled={busy} onclick={() => void run(() => workspace.undoImport())}>Undo import</button>{/snippet}
	</NoticeMessage>
{/if}
