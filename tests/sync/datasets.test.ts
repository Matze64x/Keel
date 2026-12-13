/**
 * The data set check (2026-12): two devices' data that isn't related (different data sets, never
 * synced, data on both sides) isn't merged until the user chooses to combine it; related data syncs
 * as always and both sides end up with one data set (and the newer name).
 */
import { PeerSession, type Dataset, type DeviceInfo, type StoredBase, type SyncMessage, type SyncStore } from 'keel/sync';
import { describe, expect, it } from 'vitest';
import { itemsFormat } from './helpers';
import { addItem, EMPTY, type ItemChanges, type ItemsData } from './items-format';

const format = itemsFormat(3);

class Device implements SyncStore<ItemsData> {
	readonly info: DeviceInfo;
	bases = new Map<string, StoredBase<ItemsData>>();
	sessions: PeerSession<ItemsData, ItemChanges>[] = [];

	constructor(
		id: string,
		kind: 'pc' | 'phone',
		public working: ItemsData = EMPTY,
		public dataset: Dataset | null = null,
	) {
		this.info = { id, name: id, kind };
	}

	current() {
		return this.working;
	}

	async transact<T>(
		peer: string,
		change: (w: ItemsData, b: StoredBase<ItemsData> | null, d: Dataset | null) => { working: ItemsData; base: StoredBase<ItemsData> | null; value: T; dataset?: Dataset },
	) {
		await Promise.resolve();
		const before = this.working;
		const r = change(this.working, this.bases.get(peer) ?? null, this.dataset);
		this.working = r.working;
		if (r.base) this.bases.set(peer, r.base);
		else this.bases.delete(peer);
		const datasetChanged = r.dataset !== undefined;
		if (r.dataset) this.dataset = r.dataset;
		// (as the workspace and SyncManager: a change, of the data or the data set, goes on to the others)
		if (r.working !== before || datasetChanged) for (const s of this.sessions) if (s.peer?.id !== peer) s.localChanged();
		return r.value;
	}

	async ensureDataset(defaultName: string) {
		await Promise.resolve();
		return (this.dataset ??= { id: `set-of-${this.info.id}`, name: defaultName, renamedAt: 0 });
	}

	isEmpty(data: ItemsData) {
		return data.items.length === 0;
	}

	edit(change: (d: ItemsData) => ItemsData) {
		this.working = change(this.working);
		for (const s of this.sessions) s.localChanged();
	}

	rename(name: string, at: number) {
		this.dataset = { ...this.dataset!, name, renamedAt: at };
		for (const s of this.sessions) s.localChanged();
	}

	/** As the workspace's Clear data: no data, no bases, no data set (a new start); the sessions run on */
	clear() {
		this.working = EMPTY;
		this.bases.clear();
		this.dataset = null;
		for (const s of this.sessions) s.localChanged();
	}

	texts() {
		return this.working.items.map((i) => i.text).sort();
	}
}

/** A device on a version without data sets: its store has none */
class OldDevice extends Device {
	constructor(id: string, kind: 'pc' | 'phone', working: ItemsData = EMPTY) {
		super(id, kind, working);
		// (as if the methods didn't exist)
		Object.assign(this, { ensureDataset: undefined, isEmpty: undefined });
	}
}

const settle = async () => {
	for (let i = 0; i < 30; i++) await Promise.resolve();
};

/** PC `merger` and phone `client`, messages delivered until none are left */
class Link {
	readonly toMerger: SyncMessage[] = [];
	readonly toClient: SyncMessage[] = [];
	readonly merger: PeerSession<ItemsData, ItemChanges>;
	readonly client: PeerSession<ItemsData, ItemChanges>;
	readonly unrelated: { side: 'merger' | 'client'; theirs: Dataset; mine: Dataset }[] = [];
	readonly errors: Error[] = [];
	readonly sent: SyncMessage[] = [];
	allow = false;

	constructor(
		readonly pc: Device,
		readonly phone: Device,
		/** The manager's lasting choice to combine (`SyncManager.combine`), both sides */
		readonly combined = new Set<string>(),
	) {
		const copy = (m: SyncMessage) => {
			this.sent.push(m);
			return JSON.parse(JSON.stringify(m)) as SyncMessage;
		};
		const common = { format, appName: 'Discipline', onFailed: (e: Error) => this.errors.push(e) };
		this.merger = new PeerSession({
			...common,
			self: pc.info,
			merger: true,
			store: pc,
			peerId: phone.info.id,
			send: (m) => this.toClient.push(copy(m)),
			allowCombine: () => this.allow || combined.has(`${pc.info.id}>${phone.info.id}`),
			onUnrelated: (theirs, mine) => this.unrelated.push({ side: 'merger', theirs, mine }),
		});
		this.client = new PeerSession({
			...common,
			self: phone.info,
			merger: false,
			store: phone,
			peerId: pc.info.id,
			send: (m) => this.toMerger.push(copy(m)),
			allowCombine: () => combined.has(`${phone.info.id}>${pc.info.id}`),
			onUnrelated: (theirs, mine) => this.unrelated.push({ side: 'client', theirs, mine }),
		});
		pc.sessions.push(this.merger);
		phone.sessions.push(this.client);
		this.merger.start();
		this.client.start();
	}

	close() {
		this.merger.close();
		this.client.close();
		this.pc.sessions = this.pc.sessions.filter((x) => x !== this.merger);
		this.phone.sessions = this.phone.sessions.filter((x) => x !== this.client);
	}

	async run() {
		await settle();
		for (let guard = 0; guard < 1000; guard++) {
			const m = this.toMerger.shift();
			if (m) this.merger.receive(m);
			const c = this.toClient.shift();
			if (c) this.client.receive(c);
			await settle();
			if (this.toMerger.length === 0 && this.toClient.length === 0) return;
		}
		throw new Error('did not settle');
	}
}

const data = (...texts: string[]) => texts.reduce((d, t) => addItem(d, t, t), EMPTY);

describe('the data set check', () => {
	it('unrelated data is not merged: both sides are told, with both names', async () => {
		const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 5 });
		const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 7 });
		const link = new Link(pc, phone);
		await link.run();
		expect(pc.texts()).toEqual(['mine']);
		expect(phone.texts()).toEqual(['hers']);
		expect(link.unrelated).toEqual([
			{ side: 'merger', theirs: phone.dataset, mine: pc.dataset },
			{ side: 'client', theirs: pc.dataset, mine: phone.dataset },
		]);
		expect(link.errors).toEqual([]);
		expect(pc.bases.size + phone.bases.size).toBe(0);

		// (an edit on the phone meanwhile starts no round: nothing is sent)
		const sent = link.sent.length;
		phone.edit((d) => addItem(d, 'more', 'more'));
		await link.run();
		expect(link.sent.length).toBe(sent);
	});

	it('unrelated, then the data is cleared on either side while connected: it takes the other side’s', async () => {
		for (const side of ['merger', 'client'] as const) {
			const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 0 });
			const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 0 });
			const link = new Link(pc, phone);
			await link.run();
			expect(link.unrelated).toHaveLength(2);
			(side === 'merger' ? pc : phone).clear();
			await link.run();
			const kept = side === 'merger' ? ['hers'] : ['mine'];
			expect(pc.texts(), side).toEqual(kept);
			expect(phone.texts(), side).toEqual(kept);
			expect(phone.dataset, side).toEqual(pc.dataset);
			expect(link.errors, side).toEqual([]);
		}
	});

	it('the client’s data is cleared while a round without a base is under way: nothing is deleted elsewhere', async () => {
		const set = { id: 'a', name: 'Personal', renamedAt: 0 };
		const pc = new Device('pc', 'pc', data('both', 'pc only'), { ...set });
		const phone = new Device('phone', 'phone', data('both', 'phone only'), { ...set });
		const link = new Link(pc, phone);
		// (deliver until the merger's result for the phone's first round, never synced: no base)
		const resultNext = () => link.toClient[0]?.type === 'result';
		await settle();
		for (let guard = 0; !resultNext(); guard++) {
			if (guard > 100) throw new Error('no result');
			const m = link.toMerger.shift();
			if (m) link.merger.receive(m);
			const c = resultNext() ? undefined : link.toClient.shift();
			if (c) link.client.receive(c);
			await settle();
		}
		phone.clear();
		await settle();
		await link.run();
		expect(pc.texts()).toEqual(['both', 'pc only', 'phone only']);
		expect(phone.texts()).toEqual(['both', 'pc only', 'phone only']);
		expect(link.errors).toEqual([]);
	});

	it('combined on the phone (the client): merged, and both keep the PC’s data set', async () => {
		const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 5 });
		const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 7 });
		const link = new Link(pc, phone);
		await link.run();
		link.client.combine();
		await link.run();
		expect(pc.texts()).toEqual(['hers', 'mine']);
		expect(phone.texts()).toEqual(['hers', 'mine']);
		expect(phone.dataset).toEqual(pc.dataset);
		// (the smaller id, the newer name: the same whichever side merges)
		expect(pc.dataset).toEqual({ id: 'a', name: 'Hers', renamedAt: 7 });

		// from now on they're related: edits sync as always
		phone.edit((d) => addItem(d, 'later', 'later'));
		await link.run();
		expect(pc.texts()).toEqual(['hers', 'later', 'mine']);
	});

	it('combined on the PC (the merger): it tells the phone to start a round, and merges it', async () => {
		const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 0 });
		const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 0 });
		const link = new Link(pc, phone);
		await link.run();
		link.allow = true;
		link.merger.combine();
		await link.run();
		expect(phone.texts()).toEqual(['hers', 'mine']);
		expect(phone.dataset?.id).toBe('a');
	});

	it('a phone without data joins the PC’s data set without asking', async () => {
		const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 3 });
		const phone = new Device('phone', 'phone');
		const link = new Link(pc, phone);
		await link.run();
		expect(link.unrelated).toEqual([]);
		expect(phone.texts()).toEqual(['mine']);
		expect(phone.dataset).toEqual(pc.dataset);
	});

	it('a PC without data joins the phone’s data set without asking', async () => {
		const pc = new Device('pc', 'pc');
		const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 3 });
		const link = new Link(pc, phone);
		await link.run();
		expect(link.unrelated).toEqual([]);
		expect(pc.texts()).toEqual(['hers']);
		expect(pc.dataset).toEqual({ id: 'b', name: 'Hers', renamedAt: 3 });
	});

	it('a device with no data set yet makes one named after itself', async () => {
		const pc = new Device('Desk', 'pc');
		const phone = new Device('phone', 'phone');
		const link = new Link(pc, phone);
		await link.run();
		expect(pc.dataset).toEqual({ id: 'set-of-Desk', name: 'Desk', renamedAt: 0 });
		// (both empty: the phone takes the PC's, the merger's)
		expect(phone.dataset).toEqual(pc.dataset);
	});

	it('devices that synced before data sets existed agree on one without asking (here the PC’s, the smaller id)', async () => {
		const pc = new Device('pc', 'pc');
		const phone = new Device('phone', 'phone');
		// synced before: the same data and a base on both sides, then both updated (no data set yet)
		const both = data('shared');
		pc.working = phone.working = both;
		const base = { data: both, hash: (await import('keel/sync')).hashText(format.serialize(both)) };
		pc.bases.set('phone', base);
		phone.bases.set('pc', base);
		pc.edit((d) => addItem(d, 'pc only', 'pc only'));
		const link = new Link(pc, phone);
		await link.run();
		expect(link.unrelated).toEqual([]);
		expect(phone.texts()).toEqual(['pc only', 'shared']);
		expect(phone.dataset).toEqual(pc.dataset);
		expect(pc.dataset?.name).toBe('pc');
	});

	it('several devices linked before data sets existed end up with one data set (no flip-flop)', async () => {
		const { hashText } = await import('keel/sync');
		const both = data('shared');
		const base = { data: both, hash: hashText(format.serialize(both)) };
		const pc1 = new Device('pc1', 'pc', both);
		const pc2 = new Device('pc2', 'pc', both);
		const phone = new Device('phone', 'phone', both);
		for (const [a, b] of [[pc1, phone], [phone, pc1], [pc2, phone], [phone, pc2]] as const) a.bases.set(b.info.id, base);
		const writes: string[] = [];
		const watch = (d: Device) => {
			const transact = d.transact.bind(d);
			d.transact = (peer, change) => transact(peer, (w, b, ds) => {
				const r = change(w, b, ds);
				if (r.dataset) writes.push(`${d.info.id}:${r.dataset.id}`);
				return r;
			});
		};
		[pc1, pc2, phone].forEach(watch);
		const one = new Link(pc1, phone);
		const two = new Link(pc2, phone);
		for (let i = 0; i < 3; i++) {
			await one.run();
			await two.run();
		}
		expect(pc1.dataset?.id).toBe('set-of-pc1');
		expect(pc2.dataset?.id).toBe('set-of-pc1');
		expect(phone.dataset?.id).toBe('set-of-pc1');
		// settled: more rounds write nothing
		const settled = writes.length;
		phone.edit((d) => addItem(d, 'more', 'more'));
		await one.run();
		await two.run();
		await one.run();
		expect(writes.length).toBe(settled);
		expect(pc2.texts()).toEqual(['more', 'shared']);
	});

	it('Combine chosen while the round that finds the data unrelated is under way: not lost', async () => {
		const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 0 });
		const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 0 });
		const combined = new Set<string>();
		const link = new Link(pc, phone, combined);
		// hellos both ways, then the phone's state reaches the PC; its "unrelated" waits
		await settle();
		link.merger.receive(link.toMerger.shift()!);
		link.client.receive(link.toClient.shift()!);
		await settle();
		link.merger.receive(link.toMerger.shift()!);
		await settle();
		expect(link.toClient[0]?.type).toBe('unrelated');
		combined.add('phone>pc');
		link.client.combine();
		await link.run();
		expect(phone.texts()).toEqual(['hers', 'mine']);
		expect(pc.texts()).toEqual(['hers', 'mine']);
	});

	it('Combine chosen on the phone lasts across a new connection', async () => {
		const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 0 });
		const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 0 });
		const combined = new Set<string>();
		const first = new Link(pc, phone, combined);
		await first.run();
		first.close();
		combined.add('phone>pc');
		const second = new Link(pc, phone, combined);
		await second.run();
		expect(pc.texts()).toEqual(['hers', 'mine']);
		expect(second.unrelated).toEqual([]);
	});

	it('a name chosen on the phone while a round is under way isn’t lost', async () => {
		const pc = new Device('pc', 'pc', data('x'), { id: 'a', name: 'PC', renamedAt: 0 });
		const phone = new Device('phone', 'phone', data('x'), { id: 'a', name: 'PC', renamedAt: 0 });
		const link = new Link(pc, phone);
		await link.run();
		pc.rename('From the PC', 10);
		// the round the PC's change starts: the phone renames before the result arrives
		await settle();
		link.client.receive(link.toClient.shift()!);
		await settle();
		link.merger.receive(link.toMerger.shift()!);
		await settle();
		expect(link.toClient[0]?.type).toBe('result');
		phone.dataset = { id: 'a', name: 'From the phone', renamedAt: 20 };
		await link.run();
		expect(phone.dataset).toEqual({ id: 'a', name: 'From the phone', renamedAt: 20 });
		expect(pc.dataset).toEqual({ id: 'a', name: 'From the phone', renamedAt: 20 });
	});

	it('a data set that can’t be read or made fails the session (retried by the transport): never a round without the check', async () => {
		const pc = new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 0 });
		const phone = new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 0 });
		let failing = true;
		const ensure = pc.ensureDataset.bind(pc);
		pc.ensureDataset = async (name) => {
			if (failing) throw new Error('storage failed');
			return ensure(name);
		};
		const link = new Link(pc, phone);
		await link.run();
		expect(link.errors.map((e) => e.message)).toContain('storage failed');
		expect(pc.texts()).toEqual(['mine']);
		expect(phone.texts()).toEqual(['hers']);
		failing = false;
	});

	it('the newer name wins, whichever side chose it', async () => {
		const pc = new Device('pc', 'pc', data('x'), { id: 'a', name: 'PC', renamedAt: 0 });
		const phone = new Device('phone', 'phone', data('x'), { id: 'a', name: 'PC', renamedAt: 0 });
		const link = new Link(pc, phone);
		await link.run();

		phone.rename('Personal', 10);
		await link.run();
		expect(pc.dataset).toEqual({ id: 'a', name: 'Personal', renamedAt: 10 });

		pc.rename('Mine', 20);
		await link.run();
		expect(phone.dataset).toEqual({ id: 'a', name: 'Mine', renamedAt: 20 });

		// an older name doesn't win
		phone.dataset = { id: 'a', name: 'Stale', renamedAt: 15 };
		phone.edit((d) => addItem(d, 'y', 'y'));
		await link.run();
		expect(phone.dataset).toEqual({ id: 'a', name: 'Mine', renamedAt: 20 });
		expect(pc.dataset?.name).toBe('Mine');
	});

	it('a device on an older version (no data sets) syncs as before, without the check', async () => {
		for (const [pc, phone] of [
			[new OldDevice('pc', 'pc', data('mine')), new Device('phone', 'phone', data('hers'), { id: 'b', name: 'Hers', renamedAt: 0 })],
			[new Device('pc', 'pc', data('mine'), { id: 'a', name: 'Personal', renamedAt: 0 }), new OldDevice('phone', 'phone', data('hers'))],
		] as const) {
			const link = new Link(pc, phone);
			await link.run();
			expect(link.unrelated).toEqual([]);
			expect(link.errors).toEqual([]);
			expect(pc.texts()).toEqual(['hers', 'mine']);
			expect(phone.texts()).toEqual(['hers', 'mine']);
		}
	});

	it('an older version’s messages carry no data set; a newer one’s do (additive fields only)', async () => {
		const old = new Link(new OldDevice('pc', 'pc'), new OldDevice('phone', 'phone'));
		await old.run();
		for (const m of old.sent) expect(m).not.toHaveProperty('dataset');
		const now = new Link(new Device('pc', 'pc'), new Device('phone', 'phone'));
		await now.run();
		const hello = now.sent.find((m) => m.type === 'hello')!;
		expect(Object.keys(hello).sort()).toEqual(['dataset', 'device', 'format', 'protocol', 'type']);
		expect(now.sent.find((m) => m.type === 'result')).toHaveProperty('dataset');
	});
});
