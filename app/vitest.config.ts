// The app's unit tests (the page's logic, e.g. Keel ↔ Keel in net.svelte.ts, against a fake desktop side)
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [svelte()],
	// Svelte's browser build: runes in classes work as in the app
	resolve: { conditions: ['browser'] },
	test: { include: ['tests/**/*.test.ts'] },
});
