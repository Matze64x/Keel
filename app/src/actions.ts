/**
 * Changes to app copies, each done where the copy is: this PC's (its sync.json, the app closed),
 * another PC's (that PC's Keel, asked over Keel ↔ Keel), a phone's (connected to this Keel; else
 * the change waits in Keel's device list for the Keel the phone next connects to: `changePhone`). A
 * change between two copies (a pairing) is made on both sides: the side that must accept first
 * (the one that's dialed) before the side that dials, and undone there if the second fails.
 */
import { log } from 'keel/log';
import type { Links } from './links.svelte';
import type { NetHub } from './nets.svelte';
import type { AppUpdates } from './app-updates.svelte';
import type { ProfileChange, StandIns } from './stand-ins.svelte';
import type { Dataset } from './apps';
import { changeableNow, waitsForPhone, type Copy, type Row } from './model';
import { ipOf, NoAnswerError, type KeelNet, type OtherPc } from './net.svelte';
import { newToken, sha256, type PhoneChange, type PhoneHub } from './phones.svelte';
import type { DeviceStore, PhysicalDevice } from './store.svelte';

export interface Context {
	readonly net: KeelNet;
	readonly hub: PhoneHub;
	readonly store: DeviceStore;
	/** The running apps Keel is linked to */
	readonly links?: Links;
	/** The apps Keel syncs for ("Let Keel sync") */
	readonly nets?: NetHub;
	/** The closed apps' data, synced in their place */
	readonly standIns?: StandIns;
	/** This PC's apps updated while they're closed */
	readonly appUpdates?: AppUpdates;
	/** This PC's desktop side (Keel's commands, app/src-tauri) */
	readonly invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
	/** Reads this PC's apps anew (after a change here) */
	readonly reload: () => Promise<void>;
}

/** What the user is told when a phone's change waits for it */
export const waitNote = (copy: Copy) => `${copy.name} gets this the next time it connects to Keel.`;

/**
 * Changes a phone's copy: at once if it's connected to this Keel, else the change waits in Keel's
 * device list and the Keel it next connects to makes it (returned: a note for the user)
 */
export async function changePhone(ctx: Context, copy: Copy, change: PhoneChange): Promise<string | null> {
	if (copy.place.at === 'phone') {
		await ctx.hub.change(copy.identifier, copy.copyId, change);
		// (an older waiting one, e.g. one that failed, mustn't undo it later)
		ctx.store.supersede(copy.key, change);
		return null;
	}
	if (!waitsForPhone(copy) || copy.locked) throw new Error(copy.locked || 'It can’t be changed from here.');
	ctx.store.wait(copy.key, change);
	// (connected to another Keel: that one makes it in a moment)
	return copy.place.at === 'peer-phone' ? null : waitNote(copy);
}

/**
 * Makes the changes waiting for a phone connected to this Keel, in the order made, each tried once
 * per connection (`tried`: change id → connection); one that fails stays waiting with why (tried
 * again on the next connection). One doesn't wait for another: a newer change to the same field or
 * PC replaces the older (store `supersede`), so they don't depend on each other.
 */
export async function makeWaiting(ctx: Context, copy: Copy, tried: Map<string, number>): Promise<void> {
	if (copy.place.at !== 'phone') return;
	const conn = copy.place.session.conn;
	// (again until none is left: one may arrive meanwhile)
	for (;;) {
		ctx.store.compact(copy.key);
		const p = ctx.store.waiting(copy.key).find((w) => tried.get(w.id) !== conn);
		if (!p) return;
		tried.set(p.id, conn);
		try {
			await ctx.hub.change(copy.identifier, copy.copyId, p.change);
			ctx.store.settle(p.id, null);
			log.info('keel', `${copy.name}: made a change that waited for it (${describeChange(p.change, (id) => id)})`);
		} catch (e) {
			const why = e instanceof Error ? e.message : String(e);
			ctx.store.settle(p.id, why);
			log.warn('keel', `${copy.name}: a change that waited for it failed: ${why}`);
		}
	}
}

/**
 * Cancels a change waiting for a phone. A PC it was to be paired with accepts the phone already (its
 * token): removed there too if that PC can be changed now (returned otherwise: a note for the user).
 */
export async function cancelWaiting(ctx: Context, copy: Copy, id: string, pcs: readonly Copy[]): Promise<string | null> {
	const entry = ctx.store.waiting(copy.key).find((w) => w.id === id);
	ctx.store.settle(id, null);
	const left: string[] = [];
	for (const p of entry?.change.add ?? []) {
		if (typeof p['token'] !== 'string') continue;
		const pc = pcs.find((c) => c.copyId === p['pcId']);
		if (pc && changeableNow(pc)) {
			try {
				await forgetSide(ctx, pc, 'phone', copy.copyId);
				continue;
			} catch {
				// (said below)
			}
		}
		left.push(pc?.name ?? String(p['name'] ?? p['pcId']));
	}
	return left.length ? `${left.join(', ')} still ${left.length === 1 ? 'accepts' : 'accept'} ${copy.name}: remove it there.` : null;
}

/** A waiting change in a few words (`pcName`: a paired PC's name by its id) */
export function describeChange(change: PhoneChange, pcName: (id: string) => string): string {
	const parts: string[] = [];
	for (const p of change.add ?? []) parts.push(`Pair with ${typeof p['name'] === 'string' ? p['name'] : pcName(String(p['pcId']))}`);
	for (const id of change.remove ?? []) parts.push(`Remove ${pcName(id)}`);
	if (change.name) parts.push(`Name: ${change.name}`);
	if (change.dataset) parts.push(`Profile name: ${change.dataset.name}`);
	if (change.updates) parts.push(`Updates: ${change.updates === 'auto' ? 'Automatic' : 'Manual'}`);
	return parts.join(', ');
}

/** Why a copy can't be renamed from Keel ('' if it can): its version may be too old */
export function cantRename(copy: Copy): string {
	if (copy.locked) return copy.locked;
	if (copy.place.at === 'phone' && copy.place.session.pairings !== null && !copy.place.session.renames) return `Update the app on ${copy.place.session.name} to rename it from Keel.`;
	// (a Keel from before renames sends no phone names)
	if (copy.place.at === 'peer' && copy.place.app.phoneNames === undefined) return `Update Keel on ${copy.place.peer.name} to rename it from here.`;
	return '';
}

function editable(copy: Copy): void {
	if (copy.locked) throw new Error(copy.locked);
}

/** Renames a copy's data set (the same data set, a newer name) */
export async function renameDataset(ctx: Context, copy: Copy, name: string): Promise<string | null> {
	const why = cantRename(copy);
	if (why) throw new Error(why);
	const trimmed = name.trim();
	if (!trimmed) throw new Error('Enter a name.');
	if (!copy.dataset) throw new Error('Its data set isn’t known yet: open the app once with its latest version.');
	const dataset: Dataset = { id: copy.dataset.id, name: trimmed.slice(0, 64), renamedAt: Math.max(Date.now(), copy.dataset.renamedAt + 1) };
	const place = copy.place;
	if (place.at === 'here') {
		await ctx.invoke('keel_rename_dataset', { identifier: copy.identifier, dataset });
		// (Keel syncs its data in its place now: its phones get the new name at once)
		ctx.standIns?.remirror(copy.identifier);
	}
	else if (place.at === 'peer') await ctx.net.request(place.peer.id, { t: 'edit', identifier: copy.identifier, dataset });
	else if (copy.kind === 'phone') return changePhone(ctx, copy, { dataset });
	else throw new Error(copy.locked || 'It can’t be changed from here.');
	return null;
}

/** Gives a copy its device's name (throws if it can't be changed now) */
export async function renameOne(ctx: Context, copy: Copy, name: string): Promise<string | null> {
	const why = cantRename(copy);
	if (why) throw new Error(why);
	if (copy.name === name) return null;
	const place = copy.place;
	if (place.at === 'here') await ctx.invoke('keel_rename', { identifier: copy.identifier, name });
	else if (place.at === 'peer') await ctx.net.request(place.peer.id, { t: 'edit', identifier: copy.identifier, name });
	else if (copy.kind === 'phone') return changePhone(ctx, copy, { name });
	else throw new Error(copy.locked || 'It can’t be changed from here.');
	return null;
}

/**
 * Renames a device: Keel's name for it, every copy on it that can be changed now, and the others
 * the next time they can (`pendingNames`). This PC's or a connected PC's Keel is renamed too.
 * Returns the copies that wait.
 */
export async function renameDevice(ctx: Context, device: PhysicalDevice, copies: readonly Copy[], name: string, thisPcId: string | null): Promise<Copy[]> {
	const trimmed = name.trim().slice(0, 64);
	if (!trimmed) throw new Error('Enter a name.');
	ctx.store.putDevice({ id: device.id, name: trimmed, kind: device.kind });
	if (device.kind === 'pc') {
		if (device.id === thisPcId) await ctx.net.rename(trimmed);
		else if (ctx.net.peers[device.id]) await ctx.net.request(device.id, { t: 'rename-keel', name: trimmed }).catch(() => undefined);
	}
	const waiting: Copy[] = [];
	for (const copy of copies) {
		if (copy.name === trimmed) {
			ctx.store.setPending(copy.key, null);
			continue;
		}
		try {
			await renameOne(ctx, copy, trimmed);
			ctx.store.setPending(copy.key, null);
		} catch {
			ctx.store.setPending(copy.key, trimmed);
			waiting.push(copy);
		}
	}
	return waiting;
}

/** How another PC's copy pairs with this copy (its identity, key and address) */
function asOtherPc(ctx: Context, copy: Copy): OtherPc {
	const place = copy.place;
	if (place.at === 'here') {
		const app = place.app;
		const ip = ipOf(ctx.net.info?.address ?? null);
		if (!app.fingerprint) throw new Error('It hasn’t synced yet.');
		return { id: copy.copyId, name: copy.name, fingerprint: app.fingerprint, lastAddress: ip && app.tcpPort ? `${ip}:${app.tcpPort}` : null };
	}
	if (place.at === 'peer') {
		const app = place.app;
		if (!app.fingerprint) throw new Error('It hasn’t synced yet.');
		return { id: copy.copyId, name: copy.name, fingerprint: app.fingerprint, lastAddress: place.peer.ip && app.tcpPort ? `${place.peer.ip}:${app.tcpPort}` : null };
	}
	throw new Error('Only a PC’s copy can be paired with a PC.');
}

/** Adds `other` to a PC copy's PCs, where that copy is */
async function linkSide(ctx: Context, copy: Copy, other: OtherPc): Promise<void> {
	if (copy.place.at === 'here') await ctx.invoke('keel_link_pc', { identifier: copy.identifier, pc: other });
	else if (copy.place.at === 'peer') await ctx.net.request(copy.place.peer.id, { t: 'link', identifier: copy.identifier, pc: other });
	else throw new Error('Only a PC’s copy can be paired with a PC.');
}

/** Removes a paired device from a PC copy, where that copy is */
async function forgetSide(ctx: Context, copy: Copy, kind: 'pc' | 'phone', id: string): Promise<void> {
	if (copy.place.at === 'here') await ctx.invoke('keel_forget', { identifier: copy.identifier, kind, id });
	else if (copy.place.at === 'peer') await ctx.net.request(copy.place.peer.id, kind === 'pc' ? { t: 'unlink', identifier: copy.identifier, pcId: id } : { t: 'unlink-phone', identifier: copy.identifier, phoneId: id });
	else if (copy.kind === 'phone') await changePhone(ctx, copy, { remove: [id] });
	else throw new Error(copy.locked || 'It can’t be changed from here.');
}

/**
 * Pairs a copy with a PC's copy of the same app. If the PC's copy can be changed now, on both
 * sides; otherwise it's only handed to this copy (its address and key), and the PC asks its user
 * with a code the first time this copy reaches it. Returns a note for the user, if any.
 */
export async function addPcPairing(ctx: Context, copy: Copy, target: Copy): Promise<string | null> {
	editable(copy);
	if (!changeableNow(target)) return handOver(ctx, copy, target);
	editable(target);
	if (copy.kind === 'pc') {
		const mine = asOtherPc(ctx, copy);
		const theirs = asOtherPc(ctx, target);
		// (undone on failure only if the other side didn't know this copy before)
		const knewIt = (target.pcs ?? []).some((p) => p.id === mine.id);
		const undo = () => (knewIt ? Promise.resolve() : forgetSide(ctx, target, 'pc', mine.id).catch(() => undefined));
		// (the other side first: it accepts this copy before this one dials it)
		try {
			await linkSide(ctx, target, mine);
		} catch (e) {
			if (e instanceof NoAnswerError) await undo();
			throw e;
		}
		try {
			await linkSide(ctx, copy, theirs);
		} catch (e) {
			await undo();
			throw e;
		}
		return null;
	}
	if (copy.kind !== 'phone') throw new Error(copy.locked || 'It can’t be changed from here.');
	// a phone: the PC accepts it by a new token first, then the phone gets the PC with that token
	// (at once, or waiting for it)
	const place = target.place;
	const app = place.at === 'here' ? place.app : place.at === 'peer' ? place.app : null;
	const ip = place.at === 'here' ? ipOf(ctx.net.info?.address ?? null) : place.at === 'peer' ? place.peer.ip : null;
	if (!app || !app.fingerprint || !app.udpPort || !app.iceUfrag || !app.icePass || !ip) throw new Error(`${target.name} isn’t reachable on the network.`);
	if (place.at === 'peer' && place.app.givesPhones === false) throw new Error(`Update Keel on ${place.peer.name} first.`);
	const token = newToken();
	const phone = { id: copy.copyId, name: copy.name, tokenHash: await sha256(token) };
	const knewIt = target.phones.some((p) => p.id === copy.copyId);
	// (a new token there would lock out the phone until it gets it: it may still have the old one)
	if (knewIt && copy.place.at !== 'phone') throw new Error(`${target.name} knows ${copy.name} already: remove it there first, or pair while ${copy.name} is connected here.`);
	if (place.at === 'here') await ctx.invoke('keel_link_phone', { identifier: copy.identifier, phone });
	else if (place.at === 'peer') await ctx.net.request(place.peer.id, { t: 'link-phone', identifier: copy.identifier, phone });
	try {
		return await changePhone(ctx, copy, {
			add: [{ pcId: target.copyId, name: target.name, ip, port: app.udpPort, ufrag: app.iceUfrag, pass: app.icePass, fingerprint: app.fingerprint, token }],
		});
	} catch (e) {
		// (a phone that knew it already has an older token: that PC now accepts only the new one)
		if (!knewIt) await forgetSide(ctx, target, 'phone', copy.copyId).catch(() => undefined);
		throw e;
	}
}

/** Hands a PC that can't be changed now (its address and key, as Keel last saw them) to a copy: it asks that PC with a code */
async function handOver(ctx: Context, copy: Copy, target: Copy): Promise<string> {
	const a = target.address;
	if (!a) throw new Error(`${target.name}’s address isn’t known: open Keel there once.`);
	if (copy.kind === 'pc') {
		await linkSide(ctx, copy, { id: target.copyId, name: target.name, fingerprint: a.fingerprint, lastAddress: `${a.ip}:${a.tcpPort}` });
	} else if (copy.kind === 'phone') {
		await changePhone(ctx, copy, { add: [{ pcId: target.copyId, name: target.name, ip: a.ip, port: a.udpPort, ufrag: a.ufrag, pass: a.pass, fingerprint: a.fingerprint }] });
	} else {
		throw new Error(copy.locked || 'It can’t be changed from here.');
	}
	return `${target.name} asks you to accept ${copy.name} with a code the first time they meet.`;
}

/**
 * Removes a pairing: from this copy, and from the other side too if that can be changed now (else
 * the other side keeps knowing this copy until it's removed there: returned as a note).
 */
export async function removePairing(ctx: Context, copy: Copy, kind: 'pc' | 'phone', id: string, other: Copy | null): Promise<string | null> {
	editable(copy);
	// a phone connected through this PC's app: that pairing is the connection itself (the phone
	// keeps it: removed on this PC's side, it's refused there from now on)
	const through = (phone: Copy, pc: Copy | null) => phone.place.at === 'phone' && pc?.place.at === 'here';
	if (copy.kind === 'phone' && through(copy, other)) {
		await forgetSide(ctx, other!, 'phone', copy.copyId);
		return `${copy.name} still lists this PC: remove it there (its Settings → Devices).`;
	}
	if (other?.kind === 'phone' && through(other, copy)) {
		await forgetSide(ctx, copy, 'phone', id);
		return `${other.name} still lists this PC: remove it there (its Settings → Devices).`;
	}
	await forgetSide(ctx, copy, kind, id);
	if (!other) return null;
	if (other.kind === 'phone' && other.place.at !== 'phone' && other.locked === '') {
		await changePhone(ctx, other, { remove: [copy.copyId] });
		return null;
	}
	if (other.locked !== '' || other.place.at === 'away' || other.place.at === 'peer-phone') return `${other.name} still knows this one: remove it there too when it’s connected.`;
	try {
		await forgetSide(ctx, other, copy.kind, copy.copyId);
		return null;
	} catch {
		return `${other.name} still knows this one: remove it there too.`;
	}
}

/** Why a copy's Keel settings (Updates, backup) can't be changed from Keel now ('' if they can) */
export function cantSet(copy: Copy, appName: string): string {
	// (an app running here that Keel is linked to: its settings change through the link)
	if (copy.place.at === 'here' && copy.place.linked) return copy.place.app.error ?? (copy.backup === null ? `Update ${appName} on this PC to change this here.` : '');
	if (copy.locked) return copy.locked;
	const place = copy.place;
	if (place.at === 'phone') return place.session.pairings !== null && copy.updates === null ? `Update ${appName} on ${place.session.name} to change this from Keel.` : '';
	// (one that isn't connected here: known to take it if it told its choice before)
	if (waitsForPhone(copy)) return copy.updates === null ? `Update ${appName} on ${copy.name} to change this from Keel.` : '';
	if (place.at === 'peer' && place.app.settings === undefined) return `Update Keel on ${place.peer.name} to change this from here.`;
	if ((place.at === 'here' || place.at === 'peer') && copy.backup === null) return `Update ${appName} on ${place.at === 'here' ? 'this PC' : place.peer.name} and open it once to change this here.`;
	return '';
}

/** Sets a copy's Updates choice (automatic, or after "Update") */
export async function setUpdates(ctx: Context, copy: Copy, appName: string, updates: 'auto' | 'ask'): Promise<string | null> {
	const why = cantSet(copy, appName);
	if (why) throw new Error(why);
	const place = copy.place;
	if (place.at === 'here' && place.linked && ctx.links) await ctx.links.setSettings(copy.identifier, { updates });
	else if (place.at === 'here') await ctx.invoke('keel_set_settings', { identifier: copy.identifier, updates, backupPath: null, backupOff: false });
	else if (place.at === 'peer') await ctx.net.request(place.peer.id, { t: 'edit', identifier: copy.identifier, updates });
	else if (copy.kind === 'phone') return changePhone(ctx, copy, { updates });
	else throw new Error(copy.locked || 'It can’t be changed from here.');
	return null;
}

/** Sets (or, with null, turns off) a PC copy's backup file: written at once where it can be (the running app, or Keel in a closed app's place), else at the app's next start */
export async function setBackup(ctx: Context, copy: Copy, appName: string, path: string | null): Promise<void> {
	const why = cantSet(copy, appName);
	if (why) throw new Error(why);
	const place = copy.place;
	if (path !== null && !path.trim()) throw new Error('Choose a file.');
	if (place.at === 'here' && place.linked && ctx.links) await ctx.links.setSettings(copy.identifier, { backupPath: path });
	else if (place.at === 'here') {
		await ctx.invoke('keel_set_settings', { identifier: copy.identifier, updates: null, backupPath: path, backupOff: path === null });
		// (Keel syncs for the closed app: it writes the files in the new place, once it knows it; the
		// path is set either way, a failure shows as the file not written)
		if (path !== null && ctx.standIns?.running(copy.identifier)) {
			await ctx.reload();
			await ctx.standIns.backupAll(copy.identifier).catch((e: unknown) => log.warn('keel', `${appName}: can’t write the backup files: ${e instanceof Error ? e.message : String(e)}`));
			await ctx.reload();
		}
	} else if (place.at === 'peer') await ctx.net.request(place.peer.id, { t: 'edit', identifier: copy.identifier, backup: { path } });
	else throw new Error('Only a PC’s copy has a backup file.');
}

/** Why a copy's backup files can't be written from Keel now ('' if they can): this PC's only */
export function cantWrite(copy: Copy, appName: string, ctx: Pick<Context, 'links' | 'standIns'>): string {
	const place = copy.place;
	if (place.at !== 'here' || !copy.backup?.path) return 'Only this PC’s backup can be written from here.';
	if (place.linked) return ctx.links?.linked[copy.identifier]?.backupNow === false ? `Update ${appName} on this PC to write its backup from Keel.` : '';
	return ctx.standIns?.running(copy.identifier) ? '' : `${appName} writes it when it next starts.`;
}

/** Writes this PC's copy's backup files now (every profile's): the running app, or Keel in the closed app's place */
export async function writeBackup(ctx: Context, copy: Copy, appName: string): Promise<void> {
	const why = cantWrite(copy, appName, ctx);
	if (why) throw new Error(why);
	if (copy.place.at === 'here' && copy.place.linked && ctx.links) await ctx.links.writeBackup(copy.identifier, appName);
	else if (ctx.standIns) await ctx.standIns.backupAll(copy.identifier);
	// (its "Last written")
	await ctx.reload();
}

/** The file name an app's backup gets in a folder (as the apps suggest it: `<app>-backup.json`) */
export const backupFileName = (appName: string) => `${appName.toLowerCase()}-backup.json`;

/**
 * Backs up each of this PC's apps that can be changed now into `folder` (each its own file); the
 * others are returned with why not.
 */
export async function backUpAllTo(ctx: Context, copies: readonly { copy: Copy; appName: string }[], folder: string, join: (a: string, b: string) => Promise<string>): Promise<string[]> {
	const skipped: string[] = [];
	for (const { copy, appName } of copies) {
		try {
			await setBackup(ctx, copy, appName, await join(folder, backupFileName(appName)));
		} catch (e) {
			skipped.push(`${appName}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	return skipped;
}

/**
 * Changes the app's profiles (they go to every device with the sync): through its stand-in on
 * this PC, or the other PC's Keel for a copy there. Only where Keel syncs for the app.
 */
export async function changeProfiles(ctx: Context, copy: Copy, change: ProfileChange): Promise<void> {
	const place = copy.place;
	if (place.at === 'here') {
		if (!ctx.standIns) throw new Error('Keel doesn’t sync for this app on this PC.');
		await ctx.standIns.changeProfiles(copy.identifier, change);
	} else if (place.at === 'peer') {
		if (place.app.changesProfiles !== true) throw new Error(`Update Keel on ${place.peer.name} first, and let it sync this app.`);
		await ctx.net.request(place.peer.id, { t: 'profiles', identifier: copy.identifier, change });
	} else {
		throw new Error('Change the profiles through a PC’s copy.');
	}
}

/** How long installing an app on another PC may take (download and installer) */
const INSTALL_MS = 20 * 60_000;

/** Installs an app on a PC (this one, or another through its Keel); it's synced by Keel from then on */
export async function installApp(ctx: Context, row: Row, identifier: string): Promise<void> {
	if (row.here) await ctx.invoke('keel_app_install', { identifier });
	else if (row.installs) await ctx.net.request(row.device.id, { t: 'install', identifier }, INSTALL_MS);
	else throw new Error(`Update Keel on ${row.device.name} first.`);
	await ctx.reload();
}
