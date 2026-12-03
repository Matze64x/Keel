<!-- Settings → Appearance: Automatic / Light / Dark, with what it means. The app stores the value (per device). -->
<script lang="ts">
	import Segmented from './Segmented.svelte';
	import { THEME_CHOICES, type ThemeChoice } from './theme.svelte';

	let { value = $bindable() }: { value: ThemeChoice } = $props();
</script>

<div class="theme">
	<Segmented label="Theme" options={THEME_CHOICES} bind:value />
	<p class="muted note">On this device only. Automatic follows the system's light or dark mode.</p>
</div>

<style>
	.note {
		margin: 0.4rem 0 0;
		font-size: 0.85rem;
	}
</style>
