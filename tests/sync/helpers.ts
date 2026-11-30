/** The tests' items format as keel/sync's `SyncFormat`, for a format version (a number, or a string like CashGuard's) */
import type { SyncFormat } from 'keel/sync';
import { mergeItems, parseItems, serializeItems, summarizeItems, totalItems, type ItemChanges, type ItemsData } from './items-format';

const formats = new Map<number | string, SyncFormat<ItemsData, ItemChanges>>();

export function itemsFormat(version: number | string): SyncFormat<ItemsData, ItemChanges> {
	let format = formats.get(version);
	if (!format)
		formats.set(
			version,
			(format = {
				version,
				parse: (text) => parseItems(text, version),
				serialize: (data) => serializeItems(data, version),
				merge: (base, ours, theirs) => {
					const r = mergeItems(base, ours, theirs);
					return { data: r.data, conflicts: r.conflicts.length };
				},
				summarize: summarizeItems,
				total: totalItems,
			}),
		);
	return format;
}
