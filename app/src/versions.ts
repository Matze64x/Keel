/** The apps' versions as they show them (e.g. "2026-12-15 9744003") */

/**
 * Whether a copy showing `version` (its day and commit, e.g. "2026-12-15 9744003", as the apps show
 * it) is older than the release showing `latest`: another commit from that day or later. False when
 * either can't be read.
 */
export function isBehind(version: string, latest: string): boolean {
	const parse = (v: string) => /^(\d{4}-\d{2}-\d{2}) ([0-9a-f]{7,40})\b/.exec(v);
	const [a, b] = [parse(version), parse(latest)];
	if (!a || !b) return false;
	if (a[2]!.startsWith(b[2]!) || b[2]!.startsWith(a[2]!)) return false;
	return b[1]! >= a[1]!;
}
