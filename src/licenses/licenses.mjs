#!/usr/bin/env node
// keel-licenses: the app's third-party notices, generated from what it ships (run in the app's repo):
//
//   keel-licenses           writes public/third-party-notices.txt (served by the web app, bundled
//                           into the desktop app; Settings → App → "Open-source licenses" shows it)
//   keel-licenses --check   fails if that file is missing or out of date (the CI runs it)
//   --out <file>            another file than public/third-party-notices.txt
//
// What's in it:
// - JavaScript: every npm package reachable from package.json's `dependencies` (package-lock.json),
//   plus build tools whose code ends up in the bundle (Svelte's runtime, Vite's and vite-plugin-pwa's
//   helpers, workbox-window), except the app and Keel (the user's own; Keel's own dependencies are
//   listed, and what Keel's code is based on);
// - Rust: every crate compiled into the desktop app for the release targets (Linux, Windows):
//   normal dependencies only, no dev dependencies or proc macros (a few build-time crates remain:
//   Cargo merges a crate's build and runtime features into one); and the Rust standard library;
// - anything else from licenses.json in the repo (icons, sounds, data: `[{ "name", "what",
//   "license", "source", "text"? }]`);
// - each package's license and notice files as shipped in it (copyright lines included), each
//   distinct text once with the packages that use it. Of a choice ("MIT OR Apache-2.0") MIT is
//   taken and the declined licenses' own files are left out. A package without any license file
//   gets the standard text with its authors (MIT, BSD, ISC), else it's named with the others of its
//   license. MPL-2.0 parts also name where their source is.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const OUT = 'public/third-party-notices.txt';
/** The desktop releases' systems (app-release.yml: Linux and Windows) */
const TARGETS = ['x86_64-unknown-linux-gnu', 'x86_64-pc-windows-msvc'];
/** Build-time packages whose code ends up in the bundle */
const SHIPPED_DEV = ['svelte', 'clsx', 'esm-env', 'vite', 'rolldown', 'vite-plugin-pwa', 'workbox-window'];
const TEXT_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense|third[-_]party)([-_.].*)?$/i;
const TEXT_DIRS = ['LICENSES', 'third_party', 'third-party'];
const HERE = dirname(fileURLToPath(import.meta.url));

/** @typedef {{ name: string, version: string, license: string, source: string, authors: string[], texts: string[] }} Entry */

/** Code-point order: the same on every machine (localeCompare follows the locale) */
const cmp = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Of a license choice ("MIT OR Apache-2.0"), the one we take: MIT where offered (the shortest
 * text), else the first. A license without a choice stays as it is.
 */
export function chosenLicense(/** @type {string} */ license) {
	const options = license.replace(/[()]/g, '').split(/\s+OR\s+|\s*\/\s*/);
	if (options.length < 2 || /\bAND\b|WITH/.test(license.replace(/\(([^()]*)\)/g, ''))) return license;
	return options.find((o) => o === 'MIT') ?? options[0];
}

/** The word a license's own file is named with (LICENSE-APACHE, LICENSE-MIT, LICENSES/Zlib.txt) */
const tagOf = (/** @type {string} */ id) => id.split('-')[0].toLowerCase();

/**
 * The license and notice files of a package: in its directory, in a LICENSES/ folder (REUSE) and in
 * third_party/ folders (code it includes from others). Of a choice, the files named after the
 * declined licenses are left out (not e.g. LICENSE-THIRD-PARTY, whose notices always apply).
 */
export function textsIn(/** @type {string} */ dir, /** @type {string} */ license, /** @type {string} */ chosen) {
	if (!existsSync(dir)) return [];
	const declined = chosen === license ? [] : license.replace(/[()]/g, '').split(/\s+OR\s+|\s*\/\s*/).filter((o) => o !== chosen).map(tagOf);
	const namesDeclined = (/** @type {string} */ file) => {
		const words = file.toLowerCase().split(/[-_.]/);
		return declined.some((tag) => words.includes(tag)) && !words.includes(tagOf(chosen));
	};
	/** @type {string[]} */
	const files = [];
	const scan = (/** @type {string} */ at, /** @type {string} */ rel, /** @type {number} */ depth) => {
		for (const f of readdirSync(at).sort(cmp)) {
			const path = join(at, f);
			const isDir = statSync(path).isDirectory();
			if (isDir) {
				if (depth < 3 && (depth > 0 || TEXT_DIRS.includes(f))) scan(path, `${rel}${f}/`, depth + 1);
			} else if ((TEXT_FILE.test(f) || (rel.startsWith('LICENSES/') && /\.(txt|md)$/i.test(f))) && !/\.(html|rs|js|ts|json|c|h|py)$/i.test(f) && !namesDeclined(f)) files.push(path);
		}
	};
	scan(dir, '', 0);
	return files
		.map((f) =>
			readFileSync(f, 'utf8')
				.replace(/\r\n?/g, '\n')
				.replace(/[ \t]+$/gm, '')
				// (a build tool's file also lists what it bundles into itself, e.g. Vite's dev server: not in the app)
				.replace(/\n#+ Licenses of bundled dependencies[\s\S]*$/i, '')
				.trim(),
		)
		.filter(Boolean);
}

/** "user/repo", "github:user/repo", "git+https://…git" → a URL */
function sourceUrl(/** @type {string} */ repository, /** @type {string} */ fallback) {
	const r = repository.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://').replace(/^github:/, '');
	if (/^[\w.-]+\/[\w.-]+$/.test(r)) return `https://github.com/${r}`;
	return r || fallback;
}

/** npm packages reachable from the root's `dependencies` (not what npm marks non-dev: a git dependency drags its devDependencies in) */
export function npmEntries(/** @type {string} */ repo) {
	const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8'));
	const pk = lock.packages ?? {};
	const find = (/** @type {string} */ from, /** @type {string} */ name) => {
		let dir = from;
		for (;;) {
			const candidate = (dir ? `${dir}/` : '') + `node_modules/${name}`;
			if (pk[candidate]) return candidate;
			if (!dir) return null;
			const i = dir.lastIndexOf('/node_modules/');
			dir = i < 0 ? '' : dir.slice(0, i);
		}
	};
	/** @type {Set<string>} */
	const reached = new Set();
	const walk = (/** @type {string | null} */ path) => {
		if (path === null || reached.has(path)) return;
		reached.add(path);
		for (const d of Object.keys({ ...(pk[path].dependencies ?? {}), ...(pk[path].optionalDependencies ?? {}) })) walk(find(path, d));
	};
	for (const d of Object.keys(pk[''].dependencies ?? {})) walk(find('', d));
	// (build tools: only the package itself, not its own dependencies, which stay at build time)
	for (const d of SHIPPED_DEV) {
		const path = find('', d);
		if (path) reached.add(path);
	}
	/** @type {Entry[]} */
	const entries = [];
	for (const path of reached) {
		const name = path.replace(/^.*node_modules\//, '');
		if (name === 'keel' || pk[path].link) continue;
		const p = pk[path];
		const dir = join(repo, path);
		const json = existsSync(join(dir, 'package.json')) ? JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) : {};
		const repository = typeof json.repository === 'string' ? json.repository : (json.repository?.url ?? '');
		const license = p.license ?? json.license ?? 'see its source';
		const chosen = chosenLicense(license);
		const author = typeof json.author === 'string' ? json.author : json.author?.name;
		entries.push({
			name,
			version: p.version ?? json.version ?? '',
			license: chosen,
			source: sourceUrl(repository, `https://www.npmjs.com/package/${name}`),
			authors: author ? [author.replace(/\s*[<(].*$/, '')] : [],
			texts: textsIn(dir, license, chosen),
		});
	}
	return entries;
}

/** Rust crates compiled into the desktop app (normal dependencies from the app's crate, on the release targets) */
export function crateEntries(/** @type {string} */ manifest) {
	/** @type {Map<string, Entry>} */
	const crates = new Map();
	for (const target of TARGETS) {
		const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--manifest-path', manifest, '--filter-platform', target], { maxBuffer: 1 << 28 }).toString());
		const nodes = new Map(meta.resolve.nodes.map((/** @type {{ id: string }} */ n) => [n.id, n]));
		const packages = new Map(meta.packages.map((/** @type {{ id: string }} */ p) => [p.id, p]));
		/** @type {Set<string>} */
		const shipped = new Set();
		const walk = (/** @type {string} */ id) => {
			if (shipped.has(id)) return;
			const p = packages.get(id);
			// (a proc macro runs at build time; nothing of it is in the binary)
			if (p.targets.every((/** @type {{ kind: string[] }} */ t) => t.kind.includes('proc-macro'))) return;
			shipped.add(id);
			for (const d of nodes.get(id).deps) if (d.dep_kinds.some((/** @type {{ kind: string | null }} */ k) => k.kind === null)) walk(d.pkg);
		};
		walk(meta.resolve.root);
		for (const id of shipped) {
			const p = packages.get(id);
			if (!p.source || p.name === 'keel') continue;
			const key = `${p.name}@${p.version}`;
			if (crates.has(key)) continue;
			const dir = dirname(p.manifest_path);
			const license = p.license ?? 'see its source';
			const chosen = chosenLicense(license);
			const texts = textsIn(dir, license, chosen);
			if (p.license_file && texts.length === 0) texts.push(readFileSync(join(dir, p.license_file), 'utf8').trim());
			crates.set(key, {
				name: p.name,
				version: p.version,
				license: chosen,
				source: sourceUrl(p.repository ?? '', `https://crates.io/crates/${p.name}/${p.version}`),
				authors: (p.authors ?? []).map((/** @type {string} */ a) => a.replace(/\s*<.*$/, '')),
				texts,
			});
		}
	}
	return [...crates.values()];
}

const DISCLAIMER_MIT =
	'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.';

/** Standard license texts for parts that ship none (the copyright line from their authors) */
const STANDARD = {
	MIT: (/** @type {string} */ who) =>
		`Copyright (c) ${who}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\n${DISCLAIMER_MIT}`,
	ISC: (/** @type {string} */ who) =>
		`Copyright (c) ${who}\n\nPermission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.\n\nTHE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`,
	'BSD-3-Clause': (/** @type {string} */ who) =>
		`Copyright (c) ${who}\n\nRedistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:\n\n1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.\n\n2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.\n\n3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.\n\nTHIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`,
};

/** What Keel itself ships beyond its dependencies: code based on others' (listed for every app using Keel) */
export function keelEntries() {
	return [
		{
			name: 'idb-keyval',
			what: "Keel's IndexedDB store is based on it",
			license: 'Apache-2.0',
			source: 'https://github.com/jakearchibald/idb-keyval',
			text: readFileSync(join(HERE, 'texts/idb-keyval.txt'), 'utf8'),
		},
	];
}

/** The notices text: deterministic (sorted, code-point order, no dates), so the CI can compare it */
export function notices(/** @type {{ app: string, npm: Entry[], crates: Entry[], extra: { name: string, what?: string, license: string, source?: string, text?: string }[] }} */ { app, npm, crates, extra }) {
	const byName = (/** @type {Entry} */ a, /** @type {Entry} */ b) => cmp(a.name, b.name) || cmp(a.version, b.version);
	const label = (/** @type {Entry} */ e) => `${e.name}${e.version ? ` ${e.version}` : ''}`;
	const line = (/** @type {Entry} */ e) => `  ${label(e)}: ${e.license} (${e.source})`;
	/** @type {Entry[]} */
	const rust = crates.length > 0 ? [{ name: 'Rust standard library', version: '', license: 'MIT', source: 'https://github.com/rust-lang/rust', authors: ['The Rust Project Developers'], texts: [] }] : [];
	const all = [...npm, ...crates, ...rust].sort(byName);
	const out = [
		`Third-party software in ${app}`,
		'',
		`${app} is built with the open-source software listed here. Each part keeps its own license; the`,
		'license and notice texts follow, each text once with the parts that come with it. Where a part',
		'offers a choice of licenses, it is used under the one named here.',
	];
	const mpl = all.filter((e) => /MPL/.test(e.license));
	if (mpl.length > 0) out.push('', 'The parts under the Mozilla Public License 2.0 are used unchanged; their source code is available at:', ...mpl.map((e) => `  ${label(e)}: ${e.source}`));
	if (extra.length > 0) out.push('', 'Other material:', ...extra.map((x) => `  ${x.name}${x.what ? ` (${x.what})` : ''}: ${x.license}${x.source ? ` (${x.source})` : ''}`));
	out.push('', 'In the app (JavaScript):', ...[...npm].sort(byName).map(line));
	if (crates.length > 0) out.push('', 'In the desktop app (Rust):', ...[...crates, ...rust].sort(byName).map(line));
	/** @type {Map<string, string[]>} */
	const texts = new Map();
	const add = (/** @type {string} */ text, /** @type {string} */ who) => texts.set(text, [...(texts.get(text) ?? []), who]);
	/** @type {Entry[]} */
	const without = [];
	for (const e of all) {
		const standard = STANDARD[/** @type {keyof typeof STANDARD} */ (e.license)];
		if (e.texts.length > 0) for (const t of e.texts) add(t, label(e));
		else if (standard) add(standard(e.authors.length > 0 ? e.authors.join(', ') : `the ${e.name} authors`), label(e));
		else without.push(e);
	}
	for (const x of extra) if (x.text) add(x.text.replace(/\r\n?/g, '\n').trim(), x.name);
	if (without.length > 0)
		out.push(
			'',
			'Parts that ship no license file of their own; their license is the standard text of the one named, given with other parts under it below:',
			...without.map((e) => `  ${label(e)}: ${e.license}${e.authors.length > 0 ? `, by ${e.authors.join(', ')}` : ''}`),
		);
	out.push('', 'License and notice texts:');
	for (const [text, who] of [...texts].sort((a, b) => cmp(a[1][0], b[1][0]))) out.push('', '-'.repeat(78), `For: ${who.join(', ')}`, '', text);
	return out.join('\n') + '\n';
}

function main(/** @type {string[]} */ args) {
	const repo = process.cwd();
	const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
	const conf = join(repo, 'src-tauri/tauri.conf.json');
	const app = (existsSync(conf) && JSON.parse(readFileSync(conf, 'utf8')).productName) || pkg.name;
	const manifest = join(repo, 'src-tauri/Cargo.toml');
	const extraFile = join(repo, 'licenses.json');
	const usesKeel = Boolean(pkg.dependencies?.keel) || pkg.name === 'keel';
	const text = notices({
		app,
		npm: npmEntries(repo),
		crates: existsSync(manifest) ? crateEntries(manifest) : [],
		extra: [...(usesKeel ? keelEntries() : []), ...(existsSync(extraFile) ? JSON.parse(readFileSync(extraFile, 'utf8')) : [])],
	});
	const i = args.indexOf('--out');
	if (i >= 0 && !args[i + 1]) throw new Error('--out needs a file');
	const out = resolve(repo, i >= 0 ? args[i + 1] : OUT);
	if (args.includes('--check')) {
		// (line endings aside: a Windows checkout may turn them into CRLF)
		if (!existsSync(out) || readFileSync(out, 'utf8').replace(/\r\n/g, '\n') !== text) {
			console.error(`${out} is out of date: run \`npx keel-licenses\` and commit it.`);
			process.exit(1);
		}
		return;
	}
	// (a new app may have no public/ yet)
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, text);
	console.log(`Wrote ${out} (${Math.round(text.length / 1024)} KB).`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
