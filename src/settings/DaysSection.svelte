<!--
	Settings → Days, for an app that counts days (statistics, streaks): when a new day starts and the
	first day of the week. They're part of the app's data, so every synced device counts alike; the
	app makes the change (`onchange`, an edit of its data) and this shows a failure.
-->
<script lang="ts">
	import { attempt } from '../ui/attempt';
	import SettingsSection from './SettingsSection.svelte';
	import type { DaysChange } from './types';

	let {
		dayStart,
		weekStart,
		dayStarts,
		disabled = false,
		note = '',
		onchange,
	}: {
		/** Minutes after midnight (240: until 04:00 it's still the day before) */
		dayStart: number;
		/** 1: Monday, 7: Sunday */
		weekStart: 1 | 7;
		/** The day starts to choose from (minutes after midnight), the app's data allows */
		dayStarts: readonly number[];
		/** The data isn't loaded */
		disabled?: boolean;
		/** What the day start means in this app, e.g. "For the statistics: a puzzle solved before the new day starts counts for the day before." */
		note?: string;
		/** Makes the change (one of the two is given), not undoable (choosing the previous value undoes it); a rejection shows here */
		onchange: (changes: DaysChange) => Promise<unknown>;
	} = $props();

	const id = `days-${Math.random().toString(36).slice(2)}`;
	const time = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
	let failure = $state<string | null>(null);

	function change(select: HTMLSelectElement, changes: DaysChange) {
		failure = null;
		void attempt(
			(text) => {
				failure = text;
				// (the select still shows the choice that wasn't saved: back to the setting)
				select.value = String(changes.dayStart !== undefined ? dayStart : weekStart);
			},
			async () => void (await onchange(changes)),
		);
	}
</script>

<SettingsSection title="Days" value="{weekStart === 7 ? 'Sun' : 'Mon'} · {time(dayStart)}">
	<label for="{id}-day">New day starts at</label>
	<select id="{id}-day" {disabled} value={dayStart} onchange={(e) => change(e.currentTarget, { dayStart: Number(e.currentTarget.value) })}>
		{#each dayStarts as minutes (minutes)}
			<option value={minutes}>{time(minutes)}</option>
		{/each}
	</select>
	<label for="{id}-week">Week starts on</label>
	<select id="{id}-week" {disabled} value={weekStart} onchange={(e) => change(e.currentTarget, { weekStart: e.currentTarget.value === '7' ? 7 : 1 })}>
		<option value={1}>Monday</option>
		<option value={7}>Sunday</option>
	</select>
	<p class="muted note">{note ? `${note} ` : ''}For all synced devices.</p>
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
</SettingsSection>
