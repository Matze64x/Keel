/**
 * Every profile's data set, as an app mirrors them in sync.json (`profiles`) for Keel's desktop
 * app, which shows them all in its grid (the shown one is `dataset`, as before profiles).
 */
import type { Dataset } from './types';

/** What the mirror needs of a workspace with profiles (keel/workspace's `Workspace` has it) */
export interface ProfilesView {
	readonly profiles: readonly { readonly dataset: Dataset | null }[];
	onProfilesChange(listener: () => void): () => void;
}

/** The workspace's profiles, if it has them */
export function profilesOf(workspace: unknown): ProfilesView | null {
	const w = workspace as Partial<ProfilesView> | null;
	return w && Array.isArray(w.profiles) && typeof w.onProfilesChange === 'function' ? (w as ProfilesView) : null;
}

/**
 * The mirror: each profile's data set, each id once, in order (empty: no profile). Null while a
 * profile has no data set yet (data from before data sets, not synced yet): not mirrored then, as
 * its list would read as fewer profiles, or none.
 */
export function profilesMirror(workspace: ProfilesView): Dataset[] | null {
	const out: Dataset[] = [];
	for (const p of workspace.profiles) {
		const d = p.dataset;
		if (!d) return null;
		if (!out.some((o) => o.id === d.id)) out.push({ id: d.id, name: d.name, renamedAt: d.renamedAt });
	}
	return out;
}
