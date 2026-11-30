// Fails if two tracked files differ only by case (also counting an import without `.ts`): Windows
// file systems ignore case, so an import could resolve to the other file there.
import { execSync } from 'node:child_process';

const files = execSync('git ls-files', { encoding: 'utf8' }).split('\n').filter(Boolean);
const byKey = new Map();
for (const file of files) {
	for (const key of [file.toLowerCase(), ...(file.endsWith('.ts') ? [file.slice(0, -3).toLowerCase()] : [])]) {
		byKey.set(key, [...(byKey.get(key) ?? []), file]);
	}
}
const clashes = [...byKey.values()].filter((list) => new Set(list).size > 1);
for (const list of clashes) console.error(`These differ only by case (Windows can't tell them apart): ${list.join(', ')}`);
process.exit(clashes.length > 0 ? 1 : 0);
