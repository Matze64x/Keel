// The apps' Playwright setup: plain JavaScript (with playwright.d.ts), since Playwright loads an
// app's config through Node, which doesn't strip TypeScript inside node_modules.
import { devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

/**
 * Keel's update server (`keel-update-server`), by its absolute path (as seen where the config is
 * loaded, e.g. /work/… in Docker): also works in Keel itself, where its own bin isn't installed,
 * and whatever folder Playwright runs the command in
 */
const UPDATE_SERVER = JSON.stringify(fileURLToPath(new URL('../updates/update-server.mjs', import.meta.url)));

/** Workers per test run on a developer's machine: the apps' runs may overlap (CI keeps Playwright's default) */
const LOCAL_WORKERS = 4;

/**
 * The ports of an app's test servers, from its own range (each app has one, so the apps' tests can
 * run at the same time): `port` the dev server, +1 the published build, +8 / +9 the update servers
 * (Firefox / iPhone: publishing switches a whole server).
 * @param {number} port
 */
export function e2ePorts(port) {
	return { dev: port, published: port + 1, update: { firefox: port + 8, iphone: port + 9 } };
}

/**
 * The whole Playwright config of an app: end-to-end tests against the dev server, and against the
 * build exactly as it's published on GitHub Pages (below /<name>/, in dist-pages, which the publish
 * workflow uploads), and two published builds of different versions for the update tests
 * (`keel-update-server`). Firefox, and WebKit (Safari's engine) as on the iPhone.
 * Run it in Docker: `keel-test-e2e <envPrefix>`.
 * @param {{ name: string, envPrefix: string, port: number, viteConfig?: string, root?: string }} options
 *   name: the GitHub repository (the published base path is /<name>/); envPrefix: as for
 *   `appVersion` (`<envPrefix>_BASE`, `_VERSION_SUFFIX`); port: the app's port range (`e2ePorts`);
 *   viteConfig: a Vite config other than the default; root: the Vite root, if not the current folder
 * @returns {import('@playwright/test').PlaywrightTestConfig}
 */
export function e2eConfig({ name, envPrefix, port, viteConfig, root = '.' }) {
	const ports = e2ePorts(port);
	const base = `/${name}/`;
	/** @param {string} command  e.g. "build ...", or "" for the dev server */
	const vite = (command) => ['npx vite', command, viteConfig && `--config ${viteConfig}`].filter(Boolean).join(' ');
	/** @param {string} outDir  @param {string} [suffix] */
	const build = (outDir, suffix) => `${suffix ? `${envPrefix}_VERSION_SUFFIX=${suffix} ` : ''}${vite(`build --outDir ${outDir} --emptyOutDir`)}`;
	const updateDir = root === '.' ? 'dist-update' : `${root}/dist-update`;
	// E2E_WORKERS: a number ("10"), or a percentage ("50%") as Playwright takes it; anything else is
	// passed on as it is, and Playwright rejects it loudly
	const fromEnv = process.env['E2E_WORKERS'];
	const workers = fromEnv ? (/^\d+$/.test(fromEnv) ? Number(fromEnv) : fromEnv) : process.env['CI'] ? undefined : LOCAL_WORKERS;
	return {
		testDir: 'tests/e2e',
		outputDir: 'tests/e2e-results',
		fullyParallel: true,
		...(workers === undefined ? {} : { workers }),
		reporter: 'list',
		forbidOnly: Boolean(process.env['CI']),
		// CI machines are slower; one retry keeps timing hiccups from blocking a deployment
		retries: process.env['CI'] ? 1 : 0,
		// (read by the tests through `e2eUrls`)
		metadata: { keel: { base, ports } },
		// 127.0.0.1, not localhost: on pages from the IPv6 loopback ([::1], what "localhost" resolves
		// to for Vite) Firefox gathers no WebRTC candidates, and phone sync can't connect
		use: { baseURL: `http://127.0.0.1:${ports.dev}`, trace: 'retain-on-failure' },
		webServer: [
			{ command: vite(`--port ${ports.dev} --strictPort --host 127.0.0.1`), url: `http://127.0.0.1:${ports.dev}`, reuseExistingServer: false },
			// the published build, for what only exists there (service worker, manifest, base path)
			{
				command: `export ${envPrefix}_BASE=${base} && ${build('dist-pages')} && ${vite(`preview --outDir dist-pages --port ${ports.published} --strictPort`)}`,
				url: `http://localhost:${ports.published}${base}`,
				reuseExistingServer: false,
			},
			// two published builds of different versions, for updates (`keel-update-server`): one server
			// per project, since publishing switches a whole server
			{
				command: `export ${envPrefix}_BASE=${base} && ${build('dist-update/first')} && ${build('dist-update/next', 'next')} && (node ${UPDATE_SERVER} ${ports.update.iphone} ${base} ${updateDir} & node ${UPDATE_SERVER} ${ports.update.firefox} ${base} ${updateDir})`,
				url: `http://127.0.0.1:${ports.update.firefox}${base}`,
				reuseExistingServer: false,
			},
		],
		projects: [
			{ name: 'firefox', use: { ...devices['Desktop Firefox'] } },
			// WebKit is Safari's engine: the closest to the iPhone we can test here
			{ name: 'iphone', use: { ...devices['iPhone 15'] } },
		],
	};
}

/**
 * Where a test finds the app's servers (from the config `e2eConfig` made): the published build,
 * and this project's update server (its root: `/publish/next` etc. switch it; the app is below
 * `base`). There are two update servers: `iphone` has one, every other project shares Firefox's.
 * @param {import('@playwright/test').TestInfo} testInfo
 */
export function e2eUrls(testInfo) {
	const { base, ports } = /** @type {{ keel: { base: string, ports: ReturnType<typeof e2ePorts> } }} */ (testInfo.config.metadata).keel;
	const update = testInfo.project.name === 'iphone' ? ports.update.iphone : ports.update.firefox;
	return { published: `http://localhost:${ports.published}${base}`, updateServer: `http://127.0.0.1:${update}`, base };
}
