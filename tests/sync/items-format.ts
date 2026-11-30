/**
 * A small data format for the sync tests (frozen: the recorded transcripts in fixtures/ were made
 * with it, by the apps' own sync code). Items with an id and a text, in a file with a version line;
 * immutable, like the apps' data; a record-wise three-way merge like theirs.
 */
import type { ParseResult } from 'keel/workspace';

export interface Item {
	readonly id: string;
	readonly text: string;
}

export interface ItemsData {
	readonly items: readonly Item[];
}

export const EMPTY: ItemsData = { items: [] };

export function parseItems(text: string, version: number | string): ParseResult<ItemsData> {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, errors: [{ path: '', message: 'Not JSON' }] };
	}
	const r = raw as { version?: unknown; items?: unknown };
	if (typeof r !== 'object' || r === null || r.version !== version) return { ok: false, errors: [{ path: 'version', message: 'Unknown version' }] };
	if (!Array.isArray(r.items) || !r.items.every((i: Item) => typeof i?.id === 'string' && typeof i.text === 'string')) return { ok: false, errors: [{ path: 'items', message: 'Not items' }] };
	return { ok: true, data: { items: (r.items as Item[]).map((i) => ({ id: i.id, text: i.text })) }, warnings: [] };
}

/** Sorted by id: equal data gives equal text */
export function serializeItems(data: ItemsData, version: number | string): string {
	const items = [...data.items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return `{\n\t"version": ${JSON.stringify(version)},\n\t"items": [${items.map((i) => `\n\t\t${JSON.stringify({ id: i.id, text: i.text })}`).join(',')}${items.length ? '\n\t' : ''}]\n}\n`;
}

/** Record by record; a record changed on both sides differently is a conflict (ours wins) */
export function mergeItems(base: ItemsData | null, ours: ItemsData, theirs: ItemsData): { data: ItemsData; conflicts: string[] } {
	const b = new Map((base?.items ?? []).map((i) => [i.id, i]));
	const o = new Map(ours.items.map((i) => [i.id, i]));
	const t = new Map(theirs.items.map((i) => [i.id, i]));
	const ids = [...new Set([...o.keys(), ...t.keys(), ...b.keys()])].sort();
	const same = (x?: Item, y?: Item) => x?.text === y?.text && (x === undefined) === (y === undefined);
	const conflicts: string[] = [];
	const items: Item[] = [];
	for (const id of ids) {
		const [bi, oi, ti] = [b.get(id), o.get(id), t.get(id)];
		let pick: Item | undefined;
		if (same(oi, ti)) pick = oi;
		else if (base && same(oi, bi)) pick = ti;
		else if (base && same(ti, bi)) pick = oi;
		else if (!base) pick = oi ?? ti;
		else {
			conflicts.push(id);
			pick = oi ?? ti;
		}
		if (pick) items.push(pick);
	}
	const unchanged = items.length === ours.items.length && items.every((i) => o.get(i.id) === i);
	return { data: unchanged ? ours : { items }, conflicts };
}

export interface ItemChanges {
	readonly added: number;
	readonly changed: number;
	readonly deleted: number;
}

export function summarizeItems(before: ItemsData | null, after: ItemsData): ItemChanges {
	const b = new Map((before ?? EMPTY).items.map((i) => [i.id, i]));
	const a = new Map(after.items.map((i) => [i.id, i]));
	return {
		added: [...a.keys()].filter((k) => !b.has(k)).length,
		changed: [...a].filter(([k, i]) => b.has(k) && b.get(k)!.text !== i.text).length,
		deleted: [...b.keys()].filter((k) => !a.has(k)).length,
	};
}

export const totalItems = (c: ItemChanges) => c.added + c.changed + c.deleted;

export const addItem = (d: ItemsData, id: string, text: string): ItemsData => ({ items: [...d.items.filter((i) => i.id !== id), { id, text }] });
export const deleteItem = (d: ItemsData, id: string): ItemsData => ({ items: d.items.filter((i) => i.id !== id) });
