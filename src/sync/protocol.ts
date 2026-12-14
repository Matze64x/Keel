/**
 * Syncing the data between two devices over a connection, platform-independent (the transport,
 * pairing and storage are someone else's job: see `SyncStore` and `PeerSession.send`).
 *
 * Each pair of devices keeps a **base**: the data they last agreed on. One side of the connection
 * is the **merger** (the PC for a phone; the lower device id between two PCs), the other the
 * **client**. Only the client starts a round, so rounds on one connection never overlap:
 *
 *   client                                   merger
 *   state { base: hash, data | null }  ──▶   merge(base, mine, theirs); save it as working copy
 *                                             and as the new base for this client, atomically
 *                                     ◀──   result { hash, data | null (= what you sent) }
 *   save the result as working copy and as
 *   the new base, atomically
 *
 * - The client sends its data only if it differs from the base (else the merger knows it).
 * - The merger also keeps the base before (`previous`: the one the client last named) until the
 *   client names the new one: if a result never arrives (connection lost, the client's save
 *   failed), the client names the old base again, and the merge still knows what was deleted.
 * - If the client's base changed while a round was under way (its data was cleared), it drops the
 *   result and starts another round.
 * - If the base the client names isn't the merger's (one side lost or never had it), the merge
 *   runs without a base: nothing counts as deleted, both sides are combined. That errs toward
 *   keeping data. If the client sent no data then, the merger asks for it (`resend`).
 * - If the client's data changed while the round was under way, its new edits are merged on top of
 *   the result (three-way: what it sent, what it has now, the result), and another round follows.
 * - When the merger's data changes (an edit, another device), it tells the client (`changed`),
 *   which then starts a round. So changes travel on: phone → PC → other PCs → their phones.
 * - Saving the working copy and the base together (one storage transaction) keeps them consistent
 *   even if the app is closed halfway.
 * Data travels in the file format, so it's checked like a file; both sides must use the same
 * format version and protocol (checked in `hello`).
 *
 * **Data sets** (2026-12; see `Dataset`): each side names its data set in `hello` and `state`. The
 * merger doesn't merge two devices' data that isn't related: different data sets, no base in common
 * (they never synced), and data on both sides. It answers `unrelated` instead, and both sides
 * report it (`onUnrelated`) until the user chooses to combine them (`combine()`: the client sends
 * `combine` with its next state, or the merger's `allowCombine` says yes). After a merge both sides
 * have the same data set (`result`'s `dataset`, see `agreeOn`: the one with data if the other had
 * none, else the smaller id, whichever side merges); the newer name wins. A device on an older version (no `dataset`) syncs without the check.
 *
 * Everything here is on the wire between devices that may run different versions of an app (a
 * phone updates with the web app, a PC by hand): the messages, `SYNC_PROTOCOL` and `hashText` must
 * stay exactly as they are (tests/sync/ pins them). A change must be additive, or bump
 * `SYNC_PROTOCOL` with a plan for devices on the old one.
 */
import type { Dataset, StoredBase, SyncStore } from '../workspace/data';
import type { DeviceInfo, ProfilesInfo, SyncFormat, SyncMessage, SyncReport } from './types';

export type { Dataset, DeviceInfo, DeviceKind, ProfilesInfo, SyncFormat, SyncMessage, SyncReport } from './types';
export type { StoredBase, SyncStore };

export const SYNC_PROTOCOL = 1;

/**
 * A fast 64-bit hash of a text (two 32-bit FNV-1a variants over the UTF-16 code units), as 16 hex
 * digits. Only to tell whether two devices have the same base; not for security (the connection
 * is authenticated and encrypted by the transport).
 */
export function hashText(text: string): string {
	let a = 0x811c9dc5;
	let b = 0x01000193 ^ text.length;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		a = Math.imul(a ^ c, 0x01000193);
		b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
	}
	return ((a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')).toLowerCase();
}

export class SyncError extends Error {}

/** The file text and its hash of each data object, made once (they're never changed); per format */
interface Texts<D extends object> {
	readonly texts: WeakMap<D, string>;
	readonly hashes: WeakMap<D, string>;
}
const textsByFormat = new WeakMap<SyncFormat<object, unknown>, Texts<object>>();

/** The format's helpers around its data: parsing what the other device sent, its text and hash */
class Data<D extends object, S> {
	readonly #format: SyncFormat<D, S>;
	readonly #texts: Texts<D>;

	constructor(format: SyncFormat<D, S>) {
		this.#format = format;
		let texts = textsByFormat.get(format as SyncFormat<object, unknown>);
		if (!texts) textsByFormat.set(format as SyncFormat<object, unknown>, (texts = { texts: new WeakMap(), hashes: new WeakMap() }));
		this.#texts = texts as Texts<D>;
	}

	parse(text: string): D {
		const result = this.#format.parse(text);
		if (!result.ok) {
			const [first] = result.errors;
			throw new SyncError(`The other device sent invalid data (${first?.path || 'data'}: ${first?.message}).`);
		}
		return result.data;
	}

	/** The file text of data */
	textOf(data: D): string {
		let text = this.#texts.texts.get(data);
		if (text === undefined) this.#texts.texts.set(data, (text = this.#format.serialize(data)));
		return text;
	}

	hashOf(data: D): string {
		let hash = this.#texts.hashes.get(data);
		if (hash === undefined) this.#texts.hashes.set(data, (hash = hashText(this.textOf(data))));
		return hash;
	}

	baseOf(data: D): StoredBase<D> {
		return { data, hash: this.hashOf(data) };
	}

	/** Same data (as the file would store it), regardless of object identity (by hash: a 64-bit collision is negligible) */
	same(a: D, b: D): boolean {
		return a === b || this.hashOf(a) === this.hashOf(b);
	}
}

export interface PeerSessionOptions<D extends object, S> {
	readonly self: DeviceInfo;
	/** This session answers the other side starting over: its hello says so (`again`) */
	readonly again?: boolean;
	/** Whether this side merges (else it's the client and starts the rounds) */
	readonly merger: boolean;
	readonly store: SyncStore<D>;
	/** The app's data format, merge and change summary (the data type comes from the store) */
	readonly format: SyncFormat<NoInfer<D>, S>;
	/** The app's name, in a message: "<device> runs another version of <appName>. Update both." */
	readonly appName: string;
	/**
	 * The other device's id as the transport authenticated it (its key). A `hello` naming another id
	 * is refused, so a paired device can't pass itself off as another one (and use its base).
	 */
	readonly peerId: string;
	/** Sends a message to the other device (the transport serializes it) */
	readonly send: (message: SyncMessage) => void;
	/** A round changed this device's data (or found nothing to change) */
	readonly onSynced?: (report: SyncReport<S>) => void;
	/** The session can't go on (wrong version, invalid data, …); the transport should close the connection */
	readonly onFailed?: (error: Error) => void;
	/**
	 * The session's data is gone (its profile was deleted here): a failure then tells the other side
	 * nothing (it hears of the deletion) before `onFailed`
	 */
	readonly gone?: () => boolean;
	/** Merger: the user chose to combine this device's data set with the other's (see `combine()`) */
	readonly allowCombine?: () => boolean;
	/** The data sets aren't related: nothing was merged (until `combine()`) */
	readonly onUnrelated?: (theirs: Dataset, mine: Dataset) => void;
	/** This side has profiles: told in `hello` (each profile then syncs in a session of its own) */
	readonly profiles?: () => Promise<ProfilesInfo>;
	/**
	 * The other side told its profiles in `hello`: true if they're synced in their own sessions now
	 * (this session then does no rounds; it stays for the conversation's start)
	 */
	readonly onProfiles?: (theirs: ProfilesInfo) => boolean;
	/**
	 * Data sets are related only by their id, or when one side has no data (not by a base kept for
	 * the other device: with profiles, that base may be another profile's). For a device with
	 * profiles talking to one on an older version, whose session follows whichever profile is shown.
	 * Asked each time (a function): with a single profile, a base still relates them (devices that
	 * synced before data sets existed).
	 */
	readonly strictDatasets?: boolean | (() => boolean);
}

/**
 * One connection's sync, for either side. Feed it the other side's messages (`receive`) and tell
 * it when this device's data changed (`localChanged`). Messages are handled one at a time.
 */
export class PeerSession<D extends object, S> {
	readonly #options: PeerSessionOptions<D, S>;
	readonly #data: Data<D, S>;
	#peer: DeviceInfo | null = null;
	#started = false;
	#failed = false;
	#closed = false;
	#queue: Promise<void> = Promise.resolve();
	/** Client: a round is under way (state sent, result not yet received) */
	#inRound = false;
	/** Client: start another round when this one is done */
	#again = false;
	/** Client: the working copy sent in the current round */
	#sent: D | null = null;
	/** Client: the hash of the base named in the current round (null: none) */
	#sentBase: string | null = null;
	/** Client: the id of the stored data set when the current round's state was sent (null: none) */
	#sentDataset: string | null = null;
	/** This side's data set, as last read or agreed (null: the store has none, no check) */
	#mine: Dataset | null = null;
	/** The other side's data set, as its `hello` named it (null: an older version, no check) */
	#theirs: Dataset | null = null;
	#strict(): boolean {
		const strict = this.#options.strictDatasets;
		return typeof strict === 'function' ? strict() : strict === true;
	}
	/** Client: the merger said the data sets aren't related; no rounds until it says `changed` or `combine()` */
	#unrelated = false;
	/** Client: send `combine` with the next state */
	#combine = false;
	/** Both sides have profiles: each syncs in its own session, this one does no rounds */
	#delegated = false;

	constructor(options: PeerSessionOptions<D, S>) {
		this.#options = options;
		this.#data = new Data(options.format);
	}

	get peer(): DeviceInfo | null {
		return this.#peer;
	}

	/** Starts the session: both sides introduce themselves first. */
	start(): void {
		if (this.#started) return;
		this.#started = true;
		const { self, format, store } = this.#options;
		const hello = (dataset: Dataset | null, profiles: ProfilesInfo | undefined) => {
			// (closed meanwhile: the connection is another session's now)
			if (this.#closed) return;
			this.#options.send({
				type: 'hello',
				protocol: SYNC_PROTOCOL,
				format: format.version,
				device: self,
				...(dataset ? { dataset } : {}),
				...(this.#options.again ? { again: true as const } : {}),
				...(profiles ? { profiles } : {}),
			});
		};
		// (a store without data sets: introduced at once, as always)
		if (!store.ensureDataset && !this.#options.profiles) return hello(null, undefined);
		this.#queue = this.#queue
			.then(async () => {
				if (!this.#options.profiles) return hello(store.ensureDataset ? await this.#readDataset() : null, undefined);
				// (with profiles: the profiles tell which data sets there are, and give one to data that
				// has none (`profiles`); none is made here: with no profile, there's none to give one to)
				const profiles = await this.#options.profiles();
				return hello(store.dataset ?? null, profiles);
			})
			.catch((e: unknown) => this.#fail(e instanceof Error ? e : new Error(String(e))));
	}

	/** This side's data set now (made if there's none yet; a rename may have changed it) */
	async #readDataset(): Promise<Dataset | null> {
		const { store, self } = this.#options;
		// (a failure fails the session, which the transport retries: never a round without the check)
		this.#mine = (await store.ensureDataset?.(self.name)) ?? null;
		return this.#mine;
	}

	/** The user chose to combine (this session, or lastingly: `allowCombine`) */
	#combining(): boolean {
		return this.#combine || this.#options.allowCombine?.() === true;
	}

	/**
	 * The user chose to combine the two data sets (after `onUnrelated`): the client starts a round
	 * that says so; the merger (whose `allowCombine` now says yes) tells the client to start one.
	 * (`allowCombine`, if given, is the lasting choice on either side; this only acts on it now.)
	 */
	combine(): void {
		if (this.#failed || this.#closed || !this.#peer || this.#delegated) return;
		if (this.#options.merger) {
			this.#options.send({ type: 'changed' });
			return;
		}
		this.#combine = true;
		this.#unrelated = false;
		this.#queue = this.#queue.then(() => this.#startRound()).catch((e: unknown) => this.#fail(e instanceof Error ? e : new Error(String(e))));
	}

	/** The connection is gone: nothing more is handled (nor saved). */
	close(): void {
		this.#closed = true;
	}

	receive(message: SyncMessage): void {
		// (introduce ourselves before answering anything, whatever the order of events)
		this.start();
		this.#queue = this.#queue.then(() => this.#handle(message)).catch((e: unknown) => this.#fail(e instanceof Error ? e : new Error(String(e))));
	}

	/** This device's data changed (an edit, or another device): pass it on. */
	localChanged(): void {
		if (this.#failed || this.#closed || !this.#peer || this.#delegated) return;
		if (this.#options.merger) this.#options.send({ type: 'changed' });
		// (unrelated data sets: no rounds until the user decides, or the data here was cleared: then
		// they're related, the merger takes the other side's)
		else if (!this.#unrelated || this.#options.store.isEmpty) {
			this.#queue = this.#queue
				.then(async () => {
					if (this.#unrelated && !(await this.#emptyHere())) return;
					this.#unrelated = false;
					await this.#startRound();
				})
				.catch((e: unknown) => this.#fail(e instanceof Error ? e : new Error(String(e))));
		}
	}

	/** Whether this side's data is empty now (e.g. just cleared) */
	async #emptyHere(): Promise<boolean> {
		const { store } = this.#options;
		const working = await store.transact(this.#peer!.id, (working, base) => ({ working, base, value: working }));
		return store.isEmpty?.(working) ?? false;
	}

	#fail(error: Error): void {
		// (closed, e.g. replaced by a new session for the same profile: a round still under way ends quietly)
		if (this.#failed || this.#closed) return;
		this.#failed = true;
		if (!(error instanceof RemoteError) && !this.#options.gone?.()) this.#options.send({ type: 'error', message: error.message });
		this.#options.onFailed?.(error);
	}

	async #handle(message: SyncMessage): Promise<void> {
		if (this.#failed || this.#closed) return;
		if (message.type === 'error') throw new RemoteError(`The other device stopped syncing: ${message.message}`);
		if (message.type === 'hello') return this.#hello(message);
		if (!this.#peer) throw new SyncError('The other device did not introduce itself.');
		// (the profiles' own sessions sync: a message here is a mistake, ignored)
		if (this.#delegated) return;
		const { merger } = this.#options;
		switch (message.type) {
			case 'state':
				if (!merger) throw new SyncError('Unexpected state message.');
				return this.#merge(message.base, message.data, message.dataset ?? this.#theirs, message.combine === true);
			case 'resend':
				if (merger || !this.#inRound) throw new SyncError('Unexpected resend message.');
				return this.#sendState(true);
			case 'result':
				if (merger || !this.#inRound) throw new SyncError('Unexpected result message.');
				return this.#applyResult(message.hash, message.data, message.dataset ?? null);
			case 'changed':
				if (merger) throw new SyncError('Unexpected changed message.');
				this.#unrelated = false;
				return this.#startRound();
			case 'unrelated':
				if (merger || !this.#inRound) throw new SyncError('Unexpected unrelated message.');
				return this.#stopUnrelated(message.dataset);
		}
	}

	async #hello(message: SyncMessage & { type: 'hello' }): Promise<void> {
		if (this.#peer) throw new SyncError('The other device introduced itself twice.');
		if (message.device.id !== this.#options.peerId) throw new SyncError("The other device's identity doesn't match its key.");
		if (message.protocol !== SYNC_PROTOCOL) throw new SyncError(`${message.device.name} runs another version of ${this.#options.appName}. Update both.`);
		if (message.format !== this.#options.format.version) throw new SyncError(`${message.device.name} uses another data format (${message.format}). Update both.`);
		this.#peer = message.device;
		this.#theirs = message.dataset ?? null;
		// (both sides have profiles: each syncs in its own session from now on)
		if (message.profiles && this.#options.onProfiles?.(message.profiles)) {
			this.#delegated = true;
			return;
		}
		// the client starts with a round, so both sides catch up right after connecting
		if (!this.#options.merger) await this.#startRound();
	}

	// ---------------------------------------------------------------- client

	async #startRound(): Promise<void> {
		if (this.#closed) return;
		if (this.#inRound) {
			this.#again = true;
			return;
		}
		this.#inRound = true;
		this.#again = false;
		await this.#sendState(false);
	}

	/** `full`: send the data even if it equals the base (the merger doesn't have our base) */
	async #sendState(full: boolean): Promise<void> {
		const peer = this.#peer!;
		const dataset = await this.#readDataset();
		const { working, base, stored } = await this.#options.store.transact(peer.id, (working, base, stored) => ({ working, base, value: { working, base, stored } }));
		// (profiles here, an older device there: another profile shown now isn't the data set it has)
		const theirs = this.#theirs;
		if (this.#strict() && theirs && dataset && theirs.id !== dataset.id && !this.#combining() && !(this.#options.store.isEmpty?.(working) ?? false)) {
			this.#inRound = false;
			this.#again = false;
			this.#unrelated = true;
			this.#options.onUnrelated?.(theirs, dataset);
			return;
		}
		this.#sent = working;
		this.#sentBase = base?.hash ?? null;
		this.#sentDataset = stored?.id ?? null;
		const unchanged = !full && base !== null && (base.data === working || base.hash === this.#data.hashOf(working));
		this.#options.send({
			type: 'state',
			base: base?.hash ?? null,
			data: unchanged ? null : this.#data.textOf(working),
			...(dataset ? { dataset } : {}),
			...(this.#combining() ? { combine: true as const } : {}),
		});
	}

	/** Client: the merger didn't merge, the data sets aren't related */
	async #stopUnrelated(theirs: Dataset): Promise<void> {
		this.#inRound = false;
		this.#again = false;
		this.#sent = null;
		// (the user chose to combine while this round was under way: go on with that)
		if (this.#combining()) return this.#startRound();
		this.#unrelated = true;
		if (this.#mine) this.#options.onUnrelated?.(theirs, this.#mine);
	}

	async #applyResult(hash: string, data: string | null, agreed: Dataset | null): Promise<void> {
		const peer = this.#peer!;
		const sent = this.#sent!;
		const d = this.#data;
		const { format } = this.#options;
		const result = data === null ? sent : d.parse(data);
		const base = d.baseOf(result);
		if (base.hash !== hash) throw new SyncError("The other device's result didn't arrive intact.");
		type Outcome = { changes: S; conflicts: number; again: boolean; dataset: Dataset | null } | 'outdated' | null;
		const report = await this.#options.store.transact<Outcome>(peer.id, (working, stored, storedDataset) => {
			if (this.#closed) return { working, base: stored, value: null };
			// the merger's word on the data set both have now (its id); a name chosen here since the
			// state was sent is newer: kept, and the next round tells the merger
			const current = storedDataset === undefined ? this.#mine : storedDataset;
			const dataset = current && agreed ? withNewerName(agreed, current) : null;
			const datasetChanged = dataset !== null && !sameDataset(dataset, current!);
			const tell = dataset !== null && !sameDataset(dataset, agreed!);
			// the base changed meanwhile (the data here was cleared, or the device unpaired): the result
			// no longer fits; merged with the working copy it would delete what's gone here everywhere
			if ((stored?.hash ?? null) !== this.#sentBase) return { working, base: stored, value: 'outdated' };
			// the data here was cleared meanwhile (it forgets the data set; another round may have made a
			// new one): also when the round named no base, where the check above can't tell
			if (this.#sentDataset !== null && (storedDataset?.id ?? null) !== this.#sentDataset) return { working, base: stored, value: 'outdated' };
			// edits made here since the state was sent are merged on top of the result
			const merged = working === sent ? null : format.merge(sent, working, result);
			const next = merged ? merged.data : result;
			const unchanged = d.same(next, working);
			return {
				working: unchanged ? working : next,
				base,
				value: { changes: format.summarize(working, unchanged ? working : next), conflicts: merged ? merged.conflicts : 0, again: (merged !== null && !d.same(next, result)) || tell, dataset },
				...(datasetChanged ? { dataset: dataset! } : {}),
			};
		});
		if (report === null) return;
		this.#inRound = false;
		this.#sent = null;
		this.#combine = false;
		if (report !== 'outdated' && report.dataset) this.#mine = this.#theirs = report.dataset;
		// (a new round names the base there is now: the merger then merges without deleting anything)
		if (report === 'outdated') return this.#startRound();
		this.#options.onSynced?.({ peer, changes: report.changes, conflicts: report.conflicts });
		if (report.again || this.#again) await this.#startRound();
	}

	// ---------------------------------------------------------------- merger

	async #merge(baseHash: string | null, data: string | null, theirsDataset: Dataset | null, combine: boolean): Promise<void> {
		const peer = this.#peer!;
		const d = this.#data;
		const { format, store } = this.#options;
		const theirsSent = data === null ? null : d.parse(data);
		const read = await this.#readDataset();
		const outcome = await this.#options.store.transact<MergeOutcome<D, S> | { unrelated: Dataset } | null | undefined>(peer.id, (working, stored, storedDataset) => {
			// (closed meanwhile: don't save a base for a result nobody receives)
			if (this.#closed) return { working, base: stored, value: undefined };
			const base = baseHash === null || stored === null ? null : stored.hash === baseHash ? stored : stored.previous?.hash === baseHash ? stored.previous : null;
			// "unchanged" only means something if we have the same base
			if (theirsSent === null && base === null) return { working, base: stored, value: null };
			const theirs = theirsSent ?? base!.data;
			// the data set check (both sides have data sets): only related data is merged
			// (the stored data set: a rename since it was read counts)
			const mine = read && (storedDataset === undefined ? read : storedDataset);
			let dataset: Dataset | undefined;
			let agreed: Dataset | null = null;
			if (mine && theirsDataset) {
				const isEmpty = (x: D) => store.isEmpty?.(x) ?? false;
				const related =
					mine.id === theirsDataset.id ||
					// (they synced before: from before data sets, or one side lost its base; with profiles that
					// base may be another profile's)
					(stored !== null && !this.#strict()) ||
					isEmpty(working) ||
					isEmpty(theirs) ||
					combine ||
					this.#options.allowCombine?.() === true;
				if (!related) return { working, base: stored, value: { unrelated: mine } };
				agreed = agreeOn(mine, theirsDataset, isEmpty(working), isEmpty(theirs));
				if (!sameDataset(agreed, mine)) dataset = agreed;
			}
			// nothing changed on either side since the (current) base: nothing to merge
			if (base !== null && base === stored && d.same(theirs, base.data) && d.same(working, base.data)) {
				return { working, base: stored, value: { next: working, newBase: base, theirs, changes: format.summarize(working, working), conflicts: 0, agreed }, ...(dataset ? { dataset } : {}) };
			}
			const merged = format.merge(base?.data ?? null, working, theirs);
			const next = d.same(merged.data, working) ? working : merged.data;
			// until the client names the new base, the one it named is still the common one
			const confirmed = base && { data: base.data, hash: base.hash };
			const newBase: StoredBase<D> = { ...d.baseOf(next), previous: confirmed && confirmed.hash !== d.hashOf(next) ? confirmed : null };
			return {
				working: next,
				base: newBase,
				value: { next, newBase, theirs, changes: format.summarize(working, next), conflicts: merged.conflicts, agreed },
				...(dataset ? { dataset } : {}),
			};
		});
		if (outcome === undefined) return;
		if (outcome === null) {
			this.#options.send({ type: 'resend' });
			return;
		}
		if ('unrelated' in outcome) {
			this.#options.send({ type: 'unrelated', dataset: outcome.unrelated });
			this.#options.onUnrelated?.(theirsDataset!, outcome.unrelated);
			return;
		}
		const { next, newBase, theirs, changes, conflicts, agreed } = outcome;
		if (agreed) this.#mine = agreed;
		this.#options.send({ type: 'result', hash: newBase.hash, data: d.same(next, theirs) ? null : d.textOf(next), ...(agreed ? { dataset: agreed } : {}) });
		this.#options.onSynced?.({ peer, changes, conflicts });
	}
}

interface MergeOutcome<D, S> {
	readonly next: D;
	readonly newBase: StoredBase<D>;
	readonly theirs: D;
	readonly changes: S;
	readonly conflicts: number;
	/** The data set both sides have from now on (null: no check, one side has no data sets) */
	readonly agreed: Dataset | null;
}

/**
 * The data set two related devices both keep, the same whichever of them merges (so every device
 * linked to others ends up with one): the same id; else the one with data if the other has none;
 * else the smaller id. The newer name wins.
 */
export function agreeOn(a: Dataset, b: Dataset, aEmpty: boolean, bEmpty: boolean): Dataset {
	const id = a.id === b.id ? a.id : aEmpty !== bEmpty ? (aEmpty ? b.id : a.id) : a.id < b.id ? a.id : b.id;
	return withNewerName({ ...(id === a.id ? a : b), id }, id === a.id ? b : a);
}

/** `kept` with `other`'s name if that's newer (equal times: the smaller name, so both sides agree) */
function withNewerName(kept: Dataset, other: Dataset): Dataset {
	const newer = other.renamedAt > kept.renamedAt || (other.renamedAt === kept.renamedAt && other.name < kept.name);
	return newer ? { id: kept.id, name: other.name, renamedAt: other.renamedAt } : kept;
}

function sameDataset(a: Dataset, b: Dataset): boolean {
	return a.id === b.id && a.name === b.name && a.renamedAt === b.renamedAt;
}

/** The other side reported an error (not sent back to it). */
class RemoteError extends SyncError {}
