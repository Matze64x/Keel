/**
 * Syncing the app's data between the user's devices on the local network: phones (the web app)
 * pair with a PC (the desktop app) by its QR code and connect over WebRTC; PCs pair with each other
 * and connect over TLS (the desktop app's Rust side). The sync itself (`PeerSession`) runs in the
 * page on both sides, over keel/workspace's working copy and bases.
 *
 * The app passes its data format, merge and change summary (`SyncFormat`) and its names
 * (`SyncNames`, literal: they're on users' devices and on the wire), and gets `createSync`'s
 * `PhoneSync` or `DesktopSync` for its screens (`Devices`, `SyncSwitch`).
 */
import { isDesktop } from '../desktop/tauri';
import { DesktopSync } from './desktop-sync.svelte';
import type { SyncOptions } from './options';
import { PhoneSync } from './phone-sync.svelte';

export { default as Devices } from './Devices.svelte';
export { default as QrScanner } from './QrScanner.svelte';
export { default as SyncSwitch } from './SyncSwitch.svelte';
export * from './core';
export { DesktopSync, type AskAnswer, type BlockedDevice, type PcAddressInfo, type DesktopInfo, type FoundPc, type PairedPc, type PairedPhone, type PairingQr, type PcPairing } from './desktop-sync.svelte';
export { isMerger, SyncManager, type ConnectionState, type ManagerAction, type ManagerState, type SyncConnection } from './manager.svelte';
export { PhoneSync, addressesOf, type Pairing, type PhoneSyncStatus, type StoredSync, type SyncStartup } from './phone-sync.svelte';
export { profilesMirror, profilesOf, type ProfilesView } from './profiles-mirror';
export { addGone, addressKind, applyReach, dialOrder, editedReachAt, expire as expireAddresses, learn as learnAddress, MAX_ADDRESSES, MAX_GONE, MAX_KNOWN_DEVICES, mergeKnown, order as orderAddresses, priorityOf, put as putAddress, reachWithGone, readKnown, readReach, splitAddress, STALE_S, tellKnown, typedIp, type AddressKind, type Gone, type KnownAddress, type KnownEntry, type Reach } from './addresses';

/** The sync for where the app runs: the desktop app's (Tauri) or a phone's or browser's. */
export function createSync<D extends object, S>(options: SyncOptions<D, S>): DesktopSync<D, S> | PhoneSync<D, S> {
	return isDesktop ? new DesktopSync(options) : new PhoneSync(options);
}

/** The sync of the app (what `createSync` returns) */
export type Sync<D extends object, S> = DesktopSync<D, S> | PhoneSync<D, S>;
