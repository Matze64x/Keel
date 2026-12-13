/**
 * keel/sync without its screens and Svelte state: the protocol, frames, pairing codes and the
 * WebRTC handshake. Plain TypeScript, e.g. for an app's end-to-end tests that play the other device
 * in Node (`keel/sync/core`); the app itself imports `keel/sync`.
 */
export { FRAME_PAYLOAD, FrameError, Reassembler, splitFrames } from './framing';
export { checkNames, type SyncNames, type SyncOptions, type SyncWorkspace } from './options';
export { isPcAddress, parsePairingCode, type PairingCode, type PcAddress } from './pairing-code';
export { answerFor, authMessage, connectToPc, LinkError, pairMessage, type Candidate, type FirstMessage, type PcLink, type Reply } from './phone-link';
export {
	hashText,
	PeerSession,
	SYNC_PROTOCOL,
	SyncError,
	type Dataset,
	type DeviceInfo,
	type DeviceKind,
	type PeerSessionOptions,
	type StoredBase,
	type SyncFormat,
	type SyncMessage,
	type SyncReport,
	type SyncStore,
} from './protocol';
