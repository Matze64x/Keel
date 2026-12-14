/**
 * What keel/updates found for this copy of the app, for keel/sync to tell Keel on a PC (a phone
 * introduces itself with it, so Keel's overview shows which phones have an update waiting).
 * Plain TypeScript: keel/sync reads it without loading keel/updates.
 */
export const updateStatus: { version: string | null; available: boolean; newVersion: string | null } = { version: null, available: false, newVersion: null };
