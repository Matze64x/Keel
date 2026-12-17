/**
 * The installed web app's service worker: keeps the whole app on the device (precached), so it
 * starts offline, and serves it from there. A new version installs only if the update policy
 * allows it (`policy.ts`): with automatic updates always, else only after the user tapped
 * "Update". Otherwise the browser would swap in a downloaded version at the next full start. A
 * refused version isn't even downloaded: the precache is filled only after the check.
 *
 * The app's own service worker file (vite-plugin-pwa, `strategies: 'injectManifest'`) only calls
 * `startServiceWorker`.
 */
/// <reference lib="webworker" />
import { createStore, get } from '../kv';
import { cleanupOutdatedCaches, PrecacheController, PrecacheRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { mayInstall, type UpdatePolicy } from './policy';

declare const self: ServiceWorkerGlobalScope;

export interface ServiceWorkerOptions {
	/**
	 * IndexedDB key of the update policy (Keel's shared store (src/kv), which all apps on one origin
	 * share, e.g. github.io: prefix it with the app's name). The same as the page's (`Updates`).
	 */
	readonly policyKey: string;
}

/** A message to the app's pages, which log it (`updates.svelte.ts`) */
export const SW_LOG = 'KEEL_SW_LOG';

/** How long the service worker waits at most for the update policy */
const POLICY_READ_MS = 5000;

/** Tells the app's pages (also ones it doesn't control yet) what it does */
function say(text: string): void {
	void self.clients
		.matchAll({ includeUncontrolled: true, type: 'window' })
		.then((clients) => {
			for (const client of clients) client.postMessage({ type: SW_LOG, text });
		})
		.catch(() => undefined);
}

/** The stored update policy (undefined: none, unreadable, or no answer within POLICY_READ_MS) */
async function readPolicy(policyKey: string): Promise<UpdatePolicy | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), POLICY_READ_MS)));
	try {
		return await Promise.race([get<UpdatePolicy>(policyKey, createStore()).catch(() => undefined), late]);
	} finally {
		clearTimeout(timer);
	}
}

export function startServiceWorker({ policyKey }: ServiceWorkerOptions): void {
	const precache = new PrecacheController();
	// (vite-plugin-pwa replaces `self.__WB_MANIFEST` with the list of the build's files)
	precache.addToCacheList(self.__WB_MANIFEST);

	self.addEventListener('install', (event) => {
		event.waitUntil(
			(async () => {
				const first = !self.registration.active;
				// (the page's log tells what happens here, `SW_LOG`: an install that never ends holds up every
				// later update until the app restarts)
				if (!first) say('A new version is installing: reading the update setting');
				// (a connection of its own, and at most POLICY_READ_MS: a read that doesn't answer counts
				// as no policy, which lets it install, as an unreadable one always did)
				const policy = await readPolicy(policyKey);
				const may = mayInstall(policy, first, Date.now());
				if (!first) say(policy === undefined ? 'The update setting can’t be read: installing' : may ? 'The update setting allows it: downloading the app' : 'Refused: it waits until the user updates');
				if (!may) throw new Error('A new version waits until the user updates');
				try {
					await precache.install(event);
				} catch (e) {
					if (!first) say(`Downloading the app failed: ${e instanceof Error ? e.message : String(e)}`);
					throw e;
				}
				if (!first) say('Downloaded: the new version is installed');
			})(),
		);
	});
	self.addEventListener('activate', (event) => event.waitUntil(precache.activate(event)));

	registerRoute(new PrecacheRoute(precache));
	// every page of the app is index.html (also offline)
	registerRoute(new NavigationRoute(precache.createHandlerBoundToURL('index.html')));
	cleanupOutdatedCaches();

	// "Update" (or an automatic update): the waiting version takes over, then the page reloads
	self.addEventListener('message', (event) => {
		if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') void self.skipWaiting();
	});
}
