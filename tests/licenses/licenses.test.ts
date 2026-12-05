/** keel-licenses: the license choice and the notices text (deterministic, each text once, MPL sources named) */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error (plain JS without types, run by node from the apps)
import { chosenLicense, notices, textsIn } from '../../src/licenses/licenses.mjs';

describe('keel-licenses', () => {
	it('takes MIT of a choice, else the first; a combination stays whole', () => {
		expect(chosenLicense('MIT OR Apache-2.0')).toBe('MIT');
		expect(chosenLicense('Apache-2.0 OR MIT')).toBe('MIT');
		expect(chosenLicense('MIT/Apache-2.0')).toBe('MIT');
		expect(chosenLicense('Zlib OR Apache-2.0')).toBe('Zlib');
		expect(chosenLicense('Apache-2.0')).toBe('Apache-2.0');
		expect(chosenLicense('Apache-2.0 AND ISC')).toBe('Apache-2.0 AND ISC');
		expect(chosenLicense('(MIT OR Apache-2.0) AND Unicode-3.0')).toBe('(MIT OR Apache-2.0) AND Unicode-3.0');
	});

	it('lists every part, prints each text once with its parts, names where MPL sources are', () => {
		const npm = [
			{ name: 'b', version: '1.0.0', license: 'MIT', source: 'https://b', authors: [], texts: ['MIT text'] },
			{ name: 'a', version: '2.0.0', license: 'MIT', source: 'https://a', authors: [], texts: ['MIT text'] },
		];
		const crates = [{ name: 'option-ext', version: '0.2.0', license: 'MPL-2.0', source: 'https://crates.io/crates/option-ext/0.2.0', authors: [], texts: ['MPL text'] }];
		const extra = [{ name: 'Clef', what: 'icon', license: 'public domain', source: 'https://commons' }];
		const text = notices({ app: 'Test', npm, crates, extra });
		expect(text).toBe(notices({ app: 'Test', npm: [...npm].reverse(), crates, extra }));
		expect(text).toContain('Third-party software in Test');
		expect(text).toContain('  a 2.0.0: MIT (https://a)\n  b 1.0.0: MIT (https://b)');
		expect(text).toContain('option-ext 0.2.0: https://crates.io/crates/option-ext/0.2.0');
		expect(text).toContain('Clef (icon): public domain (https://commons)');
		expect(text.match(/MIT text/g)).toHaveLength(1);
		expect(text).toContain('For: a 2.0.0, b 1.0.0');
	});

	it('gives a part without a license file the standard text with its authors, or names it with its license', () => {
		const text = notices({
			app: 'T',
			npm: [{ name: 'c', version: '1', license: 'ISC', source: 'https://c', authors: ['Ann'], texts: [] }],
			crates: [{ name: 'd', version: '2', license: 'MPL-2.0', source: 'https://d', authors: ['Bo'], texts: [] }],
			extra: [],
		});
		expect(text).toContain('Copyright (c) Ann\n\nPermission to use, copy, modify, and/or distribute');
		expect(text).toContain('  d 2: MPL-2.0, by Bo');
		// (the Rust standard library, with a desktop app)
		expect(text).toContain('Rust standard library: MIT');
	});
});

describe('textsIn: which files of a package', () => {
	const dir = (files: Record<string, string>) => {
		const root = mkdtempSync(join(tmpdir(), 'keel-licenses-'));
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(dirname(join(root, name)), { recursive: true });
			writeFileSync(join(root, name), text);
		}
		return root;
	};

	it('of a choice keeps the chosen license and every other notice, drops the declined ones', () => {
		const root = dir({ 'LICENSE-MIT': 'mit', 'LICENSE-APACHE': 'apache', 'LICENSE-THIRD-PARTY': 'tokio notice', NOTICE: 'notice', 'Cargo.toml': '' });
		expect(textsIn(root, 'MIT OR Apache-2.0', 'MIT')).toEqual(['mit', 'tokio notice', 'notice']);
	});

	it('reads LICENSES/ (REUSE) and third_party/, and a build tool loses its bundled list', () => {
		const root = dir({ 'LICENSES/MIT.txt': 'mit', 'LICENSES/Apache-2.0.txt': 'apache', 'third_party/fiat/LICENSE': 'fiat', 'LICENSE.md': '# Core\nMIT text\n\n# Licenses of bundled dependencies\nlots' });
		expect(textsIn(root, 'MIT OR Apache-2.0', 'MIT')).toEqual(['# Core\nMIT text', 'mit', 'fiat']);
	});

	it('without a choice keeps all, line endings and trailing spaces normalized', () => {
		const root = dir({ LICENSE: 'a  \r\nb\r\n', COPYRIGHT: 'c' });
		expect(textsIn(root, 'Apache-2.0 AND ISC', 'Apache-2.0 AND ISC')).toEqual(['c', 'a\nb']);
	});
});
