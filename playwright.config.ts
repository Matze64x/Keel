import { defineConfig, devices } from '@playwright/test';

// Keel's end-to-end tests, against the demo app (demo/) built as it would be published (below
// /Demo/). Run with: npm run test:e2e (in Docker, as the apps do: scripts/test-e2e.sh)
const build = (dir: string, suffix = '') =>
	`KEEL_DEMO_BASE=/Demo/ KEEL_DEMO_VERSION_SUFFIX=${suffix} npx vite build --config demo/vite.config.ts --outDir ${dir} --emptyOutDir`;

export default defineConfig({
	testDir: 'tests/e2e',
	outputDir: 'tests/e2e-results',
	fullyParallel: true,
	reporter: 'list',
	forbidOnly: Boolean(process.env['CI']),
	retries: process.env['CI'] ? 1 : 0,
	use: { trace: 'retain-on-failure' },
	webServer: [
		// two published builds of different versions, for updates (src/updates/update-server.mjs):
		// one server per project (5458 Firefox, 5459 iPhone), since publishing switches a whole
		// server. Keel's ports are 545x, each app has its own range: test runs can overlap.
		{
			command: `${build('dist-update/first')} && ${build('dist-update/next', 'next')} && (node src/updates/update-server.mjs 5459 /Demo/ demo/dist-update & node src/updates/update-server.mjs 5458 /Demo/ demo/dist-update)`,
			url: 'http://127.0.0.1:5458/Demo/',
			reuseExistingServer: false,
		},
	],
	projects: [
		{ name: 'firefox', use: { ...devices['Desktop Firefox'] } },
		// WebKit is Safari's engine: the closest to the iPhone we can test here
		{ name: 'iphone', use: { ...devices['iPhone 15'] } },
	],
});
