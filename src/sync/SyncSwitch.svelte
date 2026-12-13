<!--
	The header's sync switch: turns all networking on and off, and says how syncing goes
	(off, on, how many devices are connected, or a problem; details on hover and in Settings).
	While Keel's desktop app syncs for the app, the switch is Keel's: it shows whether sync runs
	through Keel and can't be turned off here (Settings → Sync has "Let Keel sync").
	On a PC it also shows a device asking to sync with this one (Accept / Ignore / Block, once the code
	matches the one the other device shows), and this PC asking another one.
-->
<script lang="ts" generics="D extends object, S">
	import { errorMessage } from '../ui/errors';
	import Modal from '../ui/Modal.svelte';
	import { showError } from '../ui/notice-list.svelte';
	import { DesktopSync, type AskAnswer } from './desktop-sync.svelte';
	import type { PhoneSync } from './phone-sync.svelte';

	let { sync }: { sync: DesktopSync<D, S> | PhoneSync<D, S> } = $props();

	const desktop = $derived(sync instanceof DesktopSync ? sync : null);
	const phone = $derived(sync instanceof DesktopSync ? null : sync);
	const enabled = $derived(desktop ? desktop.enabled : (phone?.enabled ?? false));
	const canChange = $derived(desktop ? desktop.info !== null : (phone?.canChange ?? false));

	/** The text, its look, and the details for the tooltip */
	const shown = $derived.by((): { text: string; look: 'off' | 'on' | 'problem'; details?: string } => {
		const connections = sync.manager.connections.length;
		const failure = Object.values(sync.manager.problems)[0];
		if (phone?.status === 'other-tab') return { text: 'Other tab syncs', look: enabled ? 'on' : 'off' };
		if (desktop?.viaKeel) {
			if (!desktop.keelActive) return { text: 'Waiting for Keel', look: 'problem', details: desktop.problem ?? 'Keel’s desktop app syncs for this app.' };
			if (connections > 0) return { text: `${connections} connected`, look: 'on', details: 'Through Keel’s desktop app' };
			if (failure) return { text: 'Sync problem', look: 'problem', details: failure };
			return { text: 'Sync on through Keel', look: 'on', details: 'Keel’s desktop app syncs for this app: switch it there.' };
		}
		if (!enabled) return { text: 'Sync off', look: 'off' };
		if (desktop?.problem) return { text: 'Sync problem', look: 'problem', details: `Syncing can’t start: ${desktop.problem}` };
		if (connections > 0) return { text: `${connections} connected`, look: 'on' };
		if (failure) return { text: 'Sync problem', look: 'problem', details: failure };
		if (desktop) return desktop.info ? { text: 'Sync on', look: 'on' } : { text: 'Starting…', look: 'on' };
		switch (phone?.status) {
			case 'connecting':
				return { text: 'Connecting…', look: 'on' };
			case 'unreachable':
				return { text: 'Offline', look: 'on', details: phone.problem ?? 'No paired PC reachable.' };
			case 'unpaired':
				return { text: 'Not paired', look: 'on', details: 'Pair with a PC in Settings.' };
			default:
				return { text: 'Sync on', look: 'on' };
		}
	});

	/** A device asking this PC, this PC asking one, or this phone asking a PC */
	const asked = $derived(desktop?.asked ?? null);
	const asking = $derived(desktop ? desktop.asking && { code: desktop.asking.code, peerName: desktop.asking.peerName } : phone?.asking ? { code: phone.asking.code, peerName: phone.asking.pcName } : null);
	let answering = $state(false);
	/** The code the user closed without answering (shown again only for another one) */
	let hidden = $state<string | null>(null);

	async function answer(choice: AskAnswer) {
		answering = true;
		try {
			await desktop!.answerAsk(choice);
		} catch (e) {
			showError(`Couldn’t answer: ${errorMessage(e)}`);
		} finally {
			answering = false;
		}
	}

	/** Switching is under way (the switch waits for it) */
	let switching = $state(false);

	async function toggle(input: HTMLInputElement) {
		const on = input.checked;
		switching = true;
		try {
			if (desktop) await desktop.setEnabled(on);
			else phone!.setEnabled(on);
		} catch (e) {
			showError(`Couldn’t turn sync ${on ? 'on' : 'off'}: ${errorMessage(e)}`);
		} finally {
			// (shows the actual state, also if switching failed)
			input.checked = desktop ? desktop.enabled : phone!.enabled;
			switching = false;
		}
	}
</script>

<label class="sync {shown.look}" title={shown.details ?? 'Sync with your devices on the local network'}>
	<input
		type="checkbox"
		role="switch"
		aria-label="Sync"
		checked={desktop?.viaKeel ? desktop.keelActive : enabled}
		disabled={switching || !canChange || (desktop?.viaKeel ?? false)}
		onchange={(e) => void toggle(e.currentTarget)}
	/>
	<span class="text" aria-live="polite">{shown.text}</span>
</label>

{#if asked && hidden !== asked.code}
	<Modal title="Sync with {asked.peerName}?" compact onclose={() => (hidden = asked.code)}>
		<div class="ask">
			<p>{asked.kind === 'phone' ? 'The phone' : 'The PC'} {asked.peerName} wants to sync {desktop!.names.appName} with this PC. Accept only if it shows this code:</p>
			<p class="code" aria-label="Code">{asked.code}</p>
			{#if asked.replaces}
				<p class="warning">A phone is paired under this one’s id ({asked.replaces}): accepting replaces that pairing. Check the code carefully.</p>
			{:else if asked.sameName}
				<p class="warning">You have another device named {asked.peerName}: this may not be it. Check the code carefully.</p>
			{/if}
			<p class="muted small">Ignore: it may ask again later. Block: it’s refused without asking until you unblock it (Settings → Devices).</p>
			<div class="buttons">
				<button type="button" class="danger" disabled={answering} onclick={() => void answer('block')}>Block</button>
				<button type="button" disabled={answering} onclick={() => void answer('ignore')}>Ignore</button>
				<button type="button" class="primary" disabled={answering} onclick={() => void answer('accept')}>Accept</button>
			</div>
		</div>
	</Modal>
{:else if asking && hidden !== asking.code}
	<Modal title="Asking {asking.peerName}" compact onclose={() => (hidden = asking.code)}>
		<div class="ask">
			<p>{asking.peerName} doesn’t know this device yet. Accept there if it shows this code:</p>
			<p class="code" aria-label="Code">{asking.code}</p>
			<div class="buttons"><button type="button" onclick={() => (hidden = asking.code)}>Hide</button></div>
		</div>
	</Modal>
{/if}

<style>
	.ask {
		display: grid;
		gap: 0.75rem;
	}
	.ask p {
		margin: 0;
	}
	.code {
		font-size: 1.6rem;
		letter-spacing: 0.12em;
		font-variant-numeric: tabular-nums;
		text-align: center;
	}
	.warning {
		color: var(--warning);
	}
	.muted {
		color: var(--muted);
	}
	.small {
		font-size: 0.85rem;
	}
	button.danger {
		border-color: var(--negative);
		color: var(--negative);
		margin-inline-end: auto;
	}
	.buttons {
		display: flex;
		gap: 0.5rem;
		justify-content: flex-end;
	}
	.sync {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		min-height: var(--tap, 2.25rem);
		padding: 0 0.75rem 0 0.3rem;
		border: 1px solid var(--control-border);
		border-radius: 999px;
		color: var(--muted);
		white-space: nowrap;
		cursor: pointer;
	}
	.sync.on {
		border-color: var(--positive, var(--accent));
		color: var(--positive, var(--accent));
	}
	.sync.problem {
		border-color: var(--negative);
		color: var(--negative);
		font-weight: 600;
	}
	.sync:has(input:focus-visible) {
		outline: 2px solid var(--focus, var(--accent));
		outline-offset: 2px;
	}
	input:focus-visible {
		outline: none;
	}
	input[role='switch']:checked {
		background: var(--positive, var(--accent));
		border-color: var(--positive, var(--accent));
	}
	input[role='switch']:checked::before {
		background: var(--surface);
	}
	@media (max-width: 40rem) {
		.sync {
			font-size: 0.9rem;
		}
	}
</style>
