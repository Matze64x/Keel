#!/usr/bin/env node
// A static file server for the build the e2e tests use (see e2eConfig in playwright.js): serves
// <dir> at the root of 127.0.0.1:<port>; a path without a file extension that isn't a file as
// index.html (as `vite preview` does), a missing file (e.g. a chunk) as 404. Not `vite preview` itself: Vite 8.4 refuses a second preview of one project (the published
// build has one), and the flag that allows it (--bypass-lock) fails on older versions.
//
// Usage: node static-server.mjs <port> <dir>
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

const [port, dir] = process.argv.slice(2);
if (!port || !/^\d+$/.test(port) || !dir) {
	console.error('Usage: node static-server.mjs <port> <dir>');
	process.exit(2);
}
const root = resolve(dir);
/** @type {Record<string, string>} */
const TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript',
	'.mjs': 'text/javascript',
	'.css': 'text/css',
	'.json': 'application/json',
	'.webmanifest': 'application/manifest+json',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
	'.wasm': 'application/wasm',
	'.txt': 'text/plain; charset=utf-8',
};

createServer((request, response) => {
	let pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
	try {
		pathname = decodeURIComponent(pathname);
	} catch {
		// (malformed: looked up as it is, which finds nothing: index.html)
	}
	let path = resolve(join(root, pathname));
	if ((path !== root && !path.startsWith(root + sep)) || !existsSync(path) || statSync(path).isDirectory()) {
		if (extname(pathname)) return void response.writeHead(404).end();
		path = join(root, 'index.html');
	}
	response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
	if (request.method === 'HEAD') return void response.end();
	createReadStream(path)
		.on('error', () => response.destroy())
		.pipe(response);
}).listen(Number(port), '127.0.0.1');
