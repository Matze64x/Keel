import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

// Keel has no build: this config only serves its own unit tests (the demo app has its own, demo/vite.config.ts)
export default defineConfig({
	plugins: [svelte()],
	// Svelte's browser build: runes in classes (keel/workspace) work as in the apps, not as in server rendering
	resolve: { conditions: ['browser'] },
	test: {
		include: ['tests/**/*.test.ts'],
	},
});
