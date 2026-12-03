/**
 * Light or dark, per device: Automatic (the system's), Light or Dark. The app keeps the choice in
 * its per-device settings (synchronously readable, e.g. localStorage, so the theme is set before
 * anything shows) and calls `followTheme` once at startup.
 *
 * The app's CSS: the light colors on `:root`, the dark ones on `:root[data-theme='dark']` (not in a
 * `prefers-color-scheme` query: `followTheme` sets `data-theme` to the theme in effect, the
 * system's for Automatic). base.css sets `color-scheme` from it. Its index.html has
 * `<html data-theme="auto">` (a dark page in the system's dark mode until followTheme runs).
 */
import { untrack } from 'svelte';

export type ThemeChoice = 'auto' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

export const THEME_CHOICES: readonly { value: ThemeChoice; label: string }[] = [
	{ value: 'auto', label: 'Automatic' },
	{ value: 'light', label: 'Light' },
	{ value: 'dark', label: 'Dark' },
];

export const isThemeChoice = (value: unknown): value is ThemeChoice => value === 'auto' || value === 'light' || value === 'dark';

/** The theme in effect: the choice, or the system's for Automatic */
export const effectiveTheme = (choice: ThemeChoice, systemDark: boolean): Theme => (choice === 'auto' ? (systemDark ? 'dark' : 'light') : choice);

/** Sets the theme on the page (`data-theme`) and the browser's bar color (every `theme-color` meta: the page's --bg) */
export function applyTheme(theme: Theme): void {
	const root = document.documentElement;
	root.dataset['theme'] = theme;
	const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
	if (bg) for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.setAttribute('content', bg);
}

/**
 * Keeps the page's theme in step with the choice (read through `choice`, so a change to a `$state`
 * it reads applies at once) and with the system's light or dark mode. Applies it right away: call
 * it in main.ts before mounting. `onapply` runs after each change (e.g. colors of the app's own
 * that depend on the theme). Returns a function that stops it.
 */
export function followTheme(choice: () => ThemeChoice, onapply?: (theme: Theme) => void): () => void {
	// (only the choice is tracked: what `onapply` reads isn't, so it may read and write state; it runs
	// again on the effect's first run, with the same theme)
	const query = matchMedia('(prefers-color-scheme: dark)');
	const update = () => {
		const theme = effectiveTheme(choice(), query.matches);
		applyTheme(theme);
		onapply?.(theme);
	};
	update();
	query.addEventListener('change', update);
	const stop = $effect.root(() => {
		$effect(() => {
			choice();
			untrack(update);
		});
	});
	return () => {
		query.removeEventListener('change', update);
		stop();
	};
}
