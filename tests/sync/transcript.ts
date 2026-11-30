/**
 * Recorded sync exchanges: two in-memory devices run a scenario (edits, deliveries in a set order,
 * lost results, cleared data, …) and every message on the wire is logged. The apps' own sync code
 * recorded fixtures/recorded.json (see `recordedFrom` there); Keel's `PeerSession` must produce
 * the same bytes, and answer each side's recorded messages the same way (transcript.test.ts).
 * The recording is a fixed record of the apps' code before Keel: a new scenario can only be
 * checked against Keel's own output, since the old code is gone from the apps.
 * Works with any session implementation (the apps' or Keel's), so the recorder shares it.
 */
import { addItem, deleteItem, EMPTY, type ItemChanges, type ItemsData } from './items-format';

export type Side = 'a' | 'b';

export interface Info {
	readonly id: string;
	readonly name: string;
	readonly kind: 'pc' | 'phone';
}

export interface Base {
	readonly data: ItemsData;
	readonly hash: string;
	readonly previous?: { readonly data: ItemsData; readonly hash: string } | null;
}

/** What the scenarios need of a session (the apps' `PeerSession` and Keel's both have it) */
export interface SessionLike {
	start(): void;
	close(): void;
	receive(message: never): void;
	localChanged(): void;
	readonly peer: { readonly id: string } | null;
}

export interface SessionSetup {
	readonly self: Info;
	readonly merger: boolean;
	readonly store: Device;
	readonly peerId: string;
	readonly send: (message: unknown) => void;
	readonly onSynced: (report: { peer: Info; changes: ItemChanges; conflicts: number }) => void;
	readonly onFailed: (error: Error) => void;
}

export type MakeSession = (setup: SessionSetup) => SessionLike;

/** A device: its working copy and a base per peer, changed atomically like the app's storage */
export class Device {
	working: ItemsData = EMPTY;
	bases = new Map<string, Base>();
	sessions: SessionLike[] = [];
	/** Fails the next `transact` (like a storage error) */
	failNext = false;

	constructor(readonly info: Info) {}

	current() {
		return this.working;
	}

	async transact<T>(peer: string, change: (working: ItemsData, base: Base | null) => { working: ItemsData; base: Base | null; value: T }) {
		await Promise.resolve();
		if (this.failNext) {
			this.failNext = false;
			throw new Error('storage failed');
		}
		const result = change(this.working, this.bases.get(peer) ?? null);
		this.working = result.working;
		if (result.base) this.bases.set(peer, result.base);
		else this.bases.delete(peer);
		return result.value;
	}

	edit(change: (data: ItemsData) => ItemsData) {
		const before = this.working;
		this.working = change(this.working);
		if (this.working !== before) for (const s of this.sessions) s.localChanged();
	}
}

/** A step of a scenario */
export type Step =
	/** Opens a connection (closing the one before): both sessions start */
	| { readonly do: 'connect' }
	/** Closes the connection; messages on their way are lost */
	| { readonly do: 'close' }
	/** Delivers the next message waiting for a side (if any) */
	| { readonly do: 'deliver'; readonly to: Side }
	/** Delivers messages until none are left */
	| { readonly do: 'run' }
	/** Delivers messages to `a` and only those to `b` that aren't of `type` (stops at the first such) */
	| { readonly do: 'runUntil'; readonly type: string }
	| { readonly do: 'add'; readonly on: Side; readonly id: string; readonly text: string }
	| { readonly do: 'delete'; readonly on: Side; readonly id: string }
	/** The data and bases cleared (another tab cleared them) */
	| { readonly do: 'clear'; readonly on: Side }
	/** The bases lost */
	| { readonly do: 'forgetBases'; readonly on: Side }
	| { readonly do: 'failNext'; readonly on: Side }
	/** Replaces the first message waiting for a side (e.g. a hello from another version) */
	| { readonly do: 'replace'; readonly to: Side; readonly text: string };

/** One thing that happened, in order */
export type Entry =
	| { readonly connect: number }
	| { readonly close: number }
	/** A message a side sent (as the transport would carry it) */
	| { readonly from: Side; readonly text: string }
	| { readonly deliver: Side }
	| { readonly replace: Side; readonly text: string }
	| { readonly step: Step }
	| { readonly synced: Side; readonly changes: ItemChanges; readonly conflicts: number }
	| { readonly failed: Side; readonly message: string };

export interface Final {
	readonly a: string;
	readonly b: string;
	/** Each side's base for the other: hash and previous hash */
	readonly baseA: readonly [string, string | null] | null;
	readonly baseB: readonly [string, string | null] | null;
}

export interface Scenario {
	readonly name: string;
	readonly steps: readonly Step[];
}

/** Lets queued promise work finish */
export async function settle() {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

const other = (side: Side): Side => (side === 'a' ? 'b' : 'a');

export const DEVICES: Record<Side, Info> = {
	a: { id: '00000000000000aa', name: 'Desk', kind: 'pc' },
	b: { id: '0123456789abcdef', name: 'My iPhone', kind: 'phone' },
};

function applyLocal(device: Device, step: Step) {
	if (step.do === 'add') device.edit((d) => addItem(d, step.id, step.text));
	else if (step.do === 'delete') device.edit((d) => deleteItem(d, step.id));
	else if (step.do === 'clear') {
		device.working = EMPTY;
		device.bases.clear();
	} else if (step.do === 'forgetBases') device.bases.clear();
	else if (step.do === 'failNext') device.failNext = true;
}

function finalOf(a: Device, b: Device, serialize: (d: ItemsData) => string): Final {
	const base = (d: Device, peer: string) => {
		const x = d.bases.get(peer);
		return x ? ([x.hash, x.previous?.hash ?? null] as const) : null;
	};
	return { a: serialize(a.working), b: serialize(b.working), baseA: base(a, DEVICES.b.id), baseB: base(b, DEVICES.a.id) };
}

/** Runs a scenario with both sides on `make`; `a` merges. Returns what happened, in order. */
export async function play(scenario: Scenario, make: MakeSession, serialize: (d: ItemsData) => string): Promise<{ log: Entry[]; final: Final }> {
	const log: Entry[] = [];
	const devices: Record<Side, Device> = { a: new Device(DEVICES.a), b: new Device(DEVICES.b) };
	let queues: Record<Side, string[]> = { a: [], b: [] };
	let sessions: Record<Side, SessionLike> | null = null;
	let connection = 0;

	const close = () => {
		if (!sessions) return;
		for (const side of ['a', 'b'] as const) {
			sessions[side].close();
			devices[side].sessions = devices[side].sessions.filter((s) => s !== sessions![side]);
		}
		sessions = null;
		queues = { a: [], b: [] };
		log.push({ close: connection });
	};
	const connect = () => {
		close();
		const n = ++connection;
		log.push({ connect: n });
		const mine = { a: [] as string[], b: [] as string[] };
		queues = mine;
		const open = (side: Side) =>
			make({
				self: DEVICES[side],
				merger: side === 'a',
				store: devices[side],
				peerId: DEVICES[other(side)].id,
				send: (message) => {
					// (a closed connection carries nothing)
					if (connection !== n || queues !== mine) return;
					const text = JSON.stringify(message);
					log.push({ from: side, text });
					mine[other(side)].push(text);
				},
				onSynced: (r) => log.push({ synced: side, changes: r.changes, conflicts: r.conflicts }),
				onFailed: (e) => log.push({ failed: side, message: e.message }),
			});
		const s = { a: open('a'), b: open('b') };
		sessions = s;
		devices.a.sessions.push(s.a);
		devices.b.sessions.push(s.b);
		s.a.start();
		s.b.start();
	};
	const deliver = async (to: Side) => {
		const text = queues[to].shift();
		if (text === undefined || !sessions) return false;
		log.push({ deliver: to });
		sessions[to].receive(JSON.parse(text) as never);
		await settle();
		return true;
	};

	for (const step of scenario.steps) {
		log.push({ step });
		switch (step.do) {
			case 'connect':
				connect();
				await settle();
				break;
			case 'close':
				close();
				break;
			case 'deliver':
				await deliver(step.to);
				break;
			case 'run':
				for (let guard = 0; ; guard++) {
					if (guard > 10_000) throw new Error('sync did not settle');
					const moved = (await deliver('a')) || (await deliver('b'));
					if (!moved) {
						await settle();
						if (queues.a.length + queues.b.length === 0) break;
					}
				}
				break;
			case 'runUntil':
				for (;;) {
					if (await deliver('a')) continue;
					const next = queues.b[0];
					if (next === undefined || (JSON.parse(next) as { type: string }).type === step.type) break;
					await deliver('b');
				}
				break;
			case 'replace':
				queues[step.to][0] = step.text;
				log.push({ replace: step.to, text: step.text });
				break;
			default:
				applyLocal(devices[step.on], step);
				await settle();
		}
	}
	close();
	return { log, final: finalOf(devices.a, devices.b, serialize) };
}

/**
 * Replays one side of a recorded exchange on `make`: that side gets the other side's recorded
 * messages when the log delivered them, and the same local steps. Returns what it sent and
 * reported, and its final data, to compare with the recording.
 */
export async function replay(side: Side, log: readonly Entry[], make: MakeSession, serialize: (d: ItemsData) => string): Promise<{ sent: string[]; events: Entry[]; data: string; base: readonly [string, string | null] | null }> {
	const device = new Device(DEVICES[side]);
	const sent: string[] = [];
	const events: Entry[] = [];
	let session: SessionLike | null = null;
	let inbox: string[] = [];
	let connection = 0;
	for (const entry of log) {
		if ('connect' in entry) {
			const n = (connection = entry.connect);
			inbox = [];
			session = make({
				self: DEVICES[side],
				merger: side === 'a',
				store: device,
				peerId: DEVICES[other(side)].id,
				send: (message) => void (connection === n && sent.push(JSON.stringify(message))),
				onSynced: (r) => events.push({ synced: side, changes: r.changes, conflicts: r.conflicts }),
				onFailed: (e) => events.push({ failed: side, message: e.message }),
			});
			device.sessions.push(session);
			session.start();
			await settle();
		} else if ('close' in entry) {
			if (session) {
				session.close();
				device.sessions = device.sessions.filter((s) => s !== session);
			}
			session = null;
			connection = -1;
		} else if ('from' in entry) {
			if (entry.from !== side) inbox.push(entry.text);
		} else if ('replace' in entry) {
			if (entry.replace === side) inbox[0] = entry.text;
		} else if ('deliver' in entry) {
			if (entry.deliver !== side) continue;
			const text = inbox.shift()!;
			session!.receive(JSON.parse(text) as never);
			await settle();
		} else if ('step' in entry) {
			const step = entry.step;
			if ('on' in step && step.on === side) {
				applyLocal(device, step);
				await settle();
			}
		}
	}
	const peer = DEVICES[other(side)].id;
	const base = device.bases.get(peer);
	return { sent, events, data: serialize(device.working), base: base ? [base.hash, base.previous?.hash ?? null] : null };
}

const add = (on: Side, id: string, text = id): Step => ({ do: 'add', on, id, text });

/** The scenarios (a: the PC, which merges; b: the phone) */
export const SCENARIOS: readonly Scenario[] = [
	{ name: 'first sync without a base combines both sides', steps: [add('a', 'p1', 'on the PC'), add('b', 'f1', 'on the phone'), { do: 'connect' }, { do: 'run' }] },
	{
		name: 'deletions and edits both ways, a conflict, and a change on the merger',
		steps: [
			add('a', 'a'),
			add('a', 'b'),
			add('a', 'c'),
			add('a', 'd'),
			{ do: 'connect' },
			{ do: 'run' },
			{ do: 'delete', on: 'b', id: 'a' },
			{ do: 'delete', on: 'a', id: 'b' },
			add('a', 'c', 'c changed on the PC'),
			add('b', 'd', 'd changed on the phone'),
			add('a', 'd', 'd changed on the PC'),
			add('b', 'e'),
			{ do: 'run' },
			add('a', 'f', 'new on the PC'),
			{ do: 'run' },
		],
	},
	{
		name: 'an edit while a round is under way is merged on top and synced in another round',
		steps: [add('a', 'first'), { do: 'connect' }, { do: 'run' }, add('b', 'sent'), { do: 'deliver', to: 'a' }, add('b', 'typed meanwhile'), { do: 'run' }],
	},
	{
		name: 'a client that lost its base merges without deleting anything',
		steps: [add('a', 'a'), add('a', 'b'), { do: 'connect' }, { do: 'run' }, { do: 'close' }, { do: 'delete', on: 'a', id: 'a' }, { do: 'forgetBases', on: 'b' }, { do: 'connect' }, { do: 'run' }],
	},
	{
		name: 'a client cleared while a round is under way drops the result',
		steps: [add('a', 'a'), add('a', 'b'), add('a', 'c'), { do: 'connect' }, { do: 'run' }, { do: 'close' }, add('b', 'new'), { do: 'connect' }, { do: 'runUntil', type: 'result' }, { do: 'clear', on: 'b' }, { do: 'run' }],
	},
	{
		name: 'a result lost on the way: the next round still knows what the merger deleted',
		steps: [
			add('a', 'keep'),
			add('a', 'gone'),
			{ do: 'connect' },
			{ do: 'run' },
			{ do: 'close' },
			{ do: 'delete', on: 'a', id: 'gone' },
			add('b', 'new'),
			{ do: 'connect' },
			{ do: 'runUntil', type: 'result' },
			{ do: 'close' },
			{ do: 'connect' },
			{ do: 'run' },
			add('a', 'later'),
			{ do: 'run' },
		],
	},
	{
		name: 'a client whose save of the result failed',
		steps: [
			add('a', 'keep'),
			add('a', 'gone'),
			{ do: 'connect' },
			{ do: 'run' },
			{ do: 'close' },
			{ do: 'delete', on: 'a', id: 'gone' },
			{ do: 'connect' },
			{ do: 'deliver', to: 'b' },
			{ do: 'deliver', to: 'a' },
			{ do: 'deliver', to: 'a' },
			{ do: 'failNext', on: 'b' },
			{ do: 'deliver', to: 'b' },
			{ do: 'run' },
			{ do: 'connect' },
			{ do: 'run' },
		],
	},
	{
		name: 'a merger that lost its base asks for the data (resend)',
		steps: [add('a', 'a'), { do: 'connect' }, { do: 'run' }, { do: 'close' }, { do: 'forgetBases', on: 'a' }, add('a', 'b'), { do: 'connect' }, { do: 'run' }],
	},
	{ name: 'nothing to do: no data either way', steps: [add('a', 'a'), { do: 'connect' }, { do: 'run' }, { do: 'close' }, { do: 'connect' }, { do: 'run' }] },
	{ name: 'a storage failure stops the session', steps: [add('b', 'a'), { do: 'failNext', on: 'a' }, { do: 'connect' }, { do: 'run' }] },
	{ name: 'a damaged result is refused', steps: [add('a', 'a'), { do: 'connect' }, { do: 'deliver', to: 'a' }, { do: 'deliver', to: 'b' }, { do: 'deliver', to: 'a' }, { do: 'replace', to: 'b', text: '{"type":"result","hash":"0000000000000000","data":null}' }, { do: 'run' }] },
	{ name: 'invalid data is refused', steps: [add('a', 'a'), { do: 'connect' }, { do: 'deliver', to: 'a' }, { do: 'deliver', to: 'b' }, { do: 'replace', to: 'a', text: '{"type":"state","base":null,"data":"{\\"version\\": 0}"}' }, { do: 'run' }] },
	{ name: 'another data format: both stop', steps: [{ do: 'connect' }, { do: 'replace', to: 'a', text: '{"type":"hello","protocol":1,"format":99,"device":{"id":"0123456789abcdef","name":"My iPhone","kind":"phone"}}' }, { do: 'run' }] },
	{ name: 'another protocol: both stop', steps: [{ do: 'connect' }, { do: 'replace', to: 'b', text: '{"type":"hello","protocol":2,"format":0,"device":{"id":"00000000000000aa","name":"Desk","kind":"pc"}}' }, { do: 'run' }] },
	{ name: 'another identity than its key', steps: [{ do: 'connect' }, { do: 'replace', to: 'a', text: '{"type":"hello","protocol":1,"format":0,"device":{"id":"1111111111111111","name":"Impostor","kind":"phone"}}' }, { do: 'run' }] },
	{ name: 'messages out of order', steps: [{ do: 'connect' }, { do: 'replace', to: 'b', text: '{"type":"result","hash":"x","data":null}' }, { do: 'run' }] },
];
