<!--
	The demo of `keel/ui`, as the apps use it: shortcuts (n: a dialog, i: a notice, g e: an error,
	u: a notice offering undo, c: clear it, Enter: confirm, ?: the help), notices, the modal dialog (a
	form whose dropdown submits on Enter; one with a close button) and the segmented choice.
-->
<script lang="ts">
	import { Modal, notices, Segmented, ShortcutHelp, shortcuts, stopTouchDefaults, type Shortcut } from 'keel/ui';
	import { demo } from './demo.svelte';

	let dialogOpen = $state(false);
	let submitted = $state<string | null>(null);
	let size = $state<'s' | 'm' | 'l'>('m');
	let fruit = $state('apple');
	let infoCount = 0;
	/** How often the dialog's `onclose` fired (not when it goes away after Save) */
	let closed = $state(0);
	let wideOpen = $state(false);
	let menuOpen = $state(false);
	let nameField: HTMLInputElement | undefined = $state();
	let padPresses = $state(0);

	$effect(() => {
		const list: Shortcut[] = [
			{ keys: ['n'], description: 'New thing', group: 'Things', run: () => (dialogOpen = true) },
			{ keys: ['i'], description: 'Say something', group: 'Things', run: () => notices.info(`Info ${++infoCount}`) },
			{ keys: ['g e'], description: 'Show an error', group: 'Things', run: () => notices.error('Something failed') },
			{ keys: ['Mod+Enter'], description: 'Save the thing', group: 'Dialog', inDialog: true, inFields: true, when: () => dialogOpen, run: () => save() },
			{ keys: ['?'], description: 'Keyboard shortcuts', group: 'General', run: () => (shortcuts.helpOpen = true) },
			{ keys: ['Enter'], description: 'Confirm', group: 'General', run: () => notices.info('Confirmed') },
			{ keys: ['c'], description: 'Clear the info', group: 'General', run: () => notices.clearInfo() },
			{ keys: ['u'], description: 'Something to undo', group: 'General', run: () => notices.info('Deleted', true) },
			{ keys: ['Mod+z'], description: 'Undo', group: 'General', run: () => demo.undone++ },
		];
		return shortcuts.add(list);
	});

	function save() {
		submitted = fruit;
		dialogOpen = false;
	}
</script>

<svelte:window onkeydown={shortcuts.handle} />

<section>
	<h2>UI</h2>
	<button onclick={() => (dialogOpen = true)}>New thing</button>
	<Segmented label="Size" bind:value={size} options={[{ value: 's', label: 'Small' }, { value: 'm', label: 'Medium' }, { value: 'l', label: 'Large' }]} />
	<p>Size: {size}</p>
	<label>Name <input type="text" bind:this={nameField} /></label>
	<button onclick={() => (wideOpen = true)}>Long dialog</button>
	<button onclick={() => (menuOpen = true)}>Menu</button>
	<p>Closed: {closed}</p>
	<p>Undone: {demo.undone}</p>
	<div class="pad" role="button" tabindex="-1" {@attach stopTouchDefaults} onpointerdown={() => (padPresses++)}>Press pad ({padPresses})</div>
	<label><input type="checkbox" bind:checked={demo.onTop} /> Notices on top</label>
	<label><input type="checkbox" bind:checked={demo.undoAvailable} /> Undo available</label>
	{#if submitted}<p>Saved: {submitted}</p>{/if}
</section>

{#if dialogOpen}
	<Modal
		title="New thing"
		onclose={() => {
			closed++;
			dialogOpen = false;
		}}
		style="--accent: #c33"
		closeButton={false}
	>
		<form
			onsubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<label>Fruit <select bind:value={fruit}><option>apple</option><option>pear</option></select></label>
			<button type="submit">Save</button>
		</form>
		<!-- (a notice while a dialog is open: it must show above it, and take clicks) -->
		<button type="button" onclick={() => notices.error('Failed in the dialog')}>Fail here</button>
	</Modal>
{/if}

{#if menuOpen}
	<!-- (closed with Escape, it moves the focus into a field on purpose, right away, as an app might) -->
	<Modal title="Row menu" onclose={() => ((menuOpen = false), nameField?.focus())} compact>
		<p><button onclick={() => (menuOpen = false)}>Rename…</button></p>
		<p><button onclick={() => (menuOpen = false)}>Delete</button></p>
	</Modal>
{/if}

{#if wideOpen}
	<Modal title="Long dialog" onclose={() => (wideOpen = false)} wide>
		<p>Long content.</p>
	</Modal>
{/if}

{#if shortcuts.helpOpen}
	<ShortcutHelp onclose={() => (shortcuts.helpOpen = false)} />
{/if}
