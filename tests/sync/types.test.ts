/** Type inference of keel/sync's wiring: the data type comes from the workspace, not the format. */
import { createSync, PeerSession, type DesktopSync, type PhoneSync, type SyncFormat, type SyncWorkspace } from 'keel/sync';
import { describe, expectTypeOf, it } from 'vitest';
import { itemsFormat } from './helpers';
import type { ItemChanges, ItemsData } from './items-format';

describe('types', () => {
	it("an app's summarize that also takes null (as the apps' summarizeChanges do) keeps the data type", () => {
		const base: SyncFormat<ItemsData, ItemChanges> = itemsFormat(1);
		// (the apps' summarizeChanges: `before` may be null)
		const format = { ...base, summarize: (before: ItemsData | null, after: ItemsData) => base.summarize(before ?? after, after) };
		const wire = (workspace: SyncWorkspace<ItemsData>) => createSync({ workspace, format, names: {} as never, report: () => {} });
		expectTypeOf(wire).returns.toEqualTypeOf<DesktopSync<ItemsData, ItemChanges> | PhoneSync<ItemsData, ItemChanges>>();
		const session = (store: SyncWorkspace<ItemsData>) => new PeerSession({ self: {} as never, merger: true, store, format, appName: 'X', peerId: 'p', send: () => {} });
		expectTypeOf(session).returns.toEqualTypeOf<PeerSession<ItemsData, ItemChanges>>();
	});
});
