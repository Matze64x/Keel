<!--
	The header's on/off switch with its state in words, the same in every app and in Keel's desktop
	app (the sync switch, Keel's Connect): a pill, green when on (`look` 'on'), red with a problem.
	Its colors are Keel's (`--status-on`, `--status-problem` in base.css), not the app's, so it looks
	the same everywhere. `onchange` gets the input: it sets `checked` back to the state there is.
-->
<script lang="ts">
	let {
		label,
		text,
		look,
		title,
		checked,
		disabled = false,
		onchange,
		class: name = '',
	}: {
		/** The switch's name for screen readers (e.g. "Sync") */
		label: string;
		/** The state in words (e.g. "Sync on") */
		text: string;
		look: 'off' | 'on' | 'problem';
		/** Details on hover */
		title?: string;
		checked: boolean;
		disabled?: boolean;
		onchange: (input: HTMLInputElement) => void;
		/** A class of its own (e.g. the sync switch's `sync`, which the apps' tests look for) */
		class?: string;
	} = $props();
</script>

<label class="status-switch {look} {name}" {title}>
	<input type="checkbox" role="switch" aria-label={label} {checked} {disabled} onchange={(e) => onchange(e.currentTarget)} />
	<span class="text" aria-live="polite">{text}</span>
</label>

<style>
	.status-switch {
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
	.status-switch.on {
		border-color: var(--status-on);
		color: var(--status-on);
	}
	.status-switch.problem {
		border-color: var(--status-problem);
		color: var(--status-problem);
		font-weight: 600;
	}
	.status-switch:has(input:focus-visible) {
		outline: 2px solid var(--focus, var(--accent));
		outline-offset: 2px;
	}
	input:focus-visible {
		outline: none;
	}
	/* (more specific than base.css's switch, whatever order the stylesheets end up in) */
	.status-switch input[type='checkbox'][role='switch']:checked {
		background: var(--status-on);
		border-color: var(--status-on);
	}
	.status-switch input[type='checkbox'][role='switch']:checked::before {
		background: var(--surface);
	}
	@media (max-width: 40rem) {
		.status-switch {
			font-size: 0.9rem;
		}
	}
</style>
