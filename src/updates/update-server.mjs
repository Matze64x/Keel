#!/usr/bin/env node
// A test server for an app's e2e update tests: serves a published build below <base>, from
// <dir>/first, or from <dir>/next (a build with another version) after a GET of /publish/next
// (/publish/first switches back), as GitHub Pages would after a new version was published. A
// toggle, not a cookie: WebKit sends no cookies with a service worker's own fetches. Run one server
// per browser project, so tests don't see each other's.
// GET /publish/next/lag/<ms> publishes the next version, but its service worker script only after
// <ms> (a CDN that still has the old sw.js while version.json is already new).
// GET /publish/next/stall publishes the next version, but never answers a request for its service
// worker script (a download that hangs, as seen on phones) until the next publish.
//
// Usage: keel-update-server <port> <base> <dir>   (an app gets it with Keel, e.g. `npx keel-update-server`)
//   e.g. keel-update-server 5418 /Discipline/ dist-update
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const [port, BASE, DIR] = process.argv.slice(2);
if (!port || !BASE?.startsWith('/') || !BASE.endsWith('/') || !DIR) {
	console.error('Usage: keel-update-server <port> <base, e.g. /App/> <dir with first/ and next/>');
	process.exit(2);
}
/** @type {Record<string, string>} */
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
let version = 'first';
/** Until when sw.js still comes from the first version (ms since 1970) */
let swLagUntil = 0;
/** Requests for sw.js held unanswered (`stall`) */
let stalled = /** @type {import('node:http').ServerResponse[]} */ ([]);
const endStalled = () => {
	for (const r of stalled) r.destroy();
	stalled = [];
};

createServer((request, response) => {
	const url = new URL(request.url ?? '/', 'http://localhost');
	const publish = /^\/publish\/(first|next)$/.exec(url.pathname);
	if (publish) {
		version = publish[1];
		swLagUntil = 0;
		endStalled();
		return void response.writeHead(204).end();
	}
	const lagged = /^\/publish\/next\/lag\/(\d+)$/.exec(url.pathname);
	if (lagged) {
		version = 'next';
		swLagUntil = Date.now() + Number(lagged[1]);
		endStalled();
		return void response.writeHead(204).end();
	}
	if (url.pathname === '/publish/next/stall') {
		version = 'stall';
		swLagUntil = 0;
		return void response.writeHead(204).end();
	}
	if (version === 'stall' && url.pathname === `${BASE}sw.js`) return void stalled.push(response);
	if (!url.pathname.startsWith(BASE)) return void response.writeHead(404).end();
	const root = join(DIR, url.pathname === `${BASE}sw.js` && Date.now() < swLagUntil ? 'first' : version === 'stall' ? 'next' : version);
	let path = normalize(join(root, url.pathname.slice(BASE.length) || 'index.html'));
	if (!path.startsWith(root) || !existsSync(path) || statSync(path).isDirectory()) path = join(root, 'index.html');
	response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
	createReadStream(path).pipe(response);
}).listen(Number(port), '127.0.0.1');
