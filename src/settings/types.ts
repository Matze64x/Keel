/** What Settings → Data needs of the app's Workspace (keel/workspace's Workspace has it) */
export interface DataWorkspace {
	readonly isDesktop: boolean;
	readonly backupPath: string | null;
	readonly backupError: string | null;
	chooseBackupFile(): Promise<void>;
	setBackupPath(path: string | null): Promise<void>;
	/** Writes every profile's backup file now */
	backupAll(): Promise<void>;
	/** Which data set this is (null: none yet; it's made when the data first syncs) */
	readonly dataset: { readonly name: string } | null;
	renameDataset(name: string): Promise<void>;
	/** The profiles (several data sets, one shown; keel/workspace) */
	readonly profiles: readonly { readonly pid: string; readonly dataset: { readonly name: string } | null; readonly current: boolean }[];
	/** Counts changes of the profiles (reactive) */
	readonly profilesRevision: number;
	/** There's a profile to keep data in (false: a new install, or every profile was deleted) */
	readonly hasProfile: boolean;
	/** Showing the chosen profile failed (its data can't be read) */
	readonly showFailed: boolean;
	switchProfile(pid: string): Promise<void>;
	createProfile(name: string): Promise<string>;
	deleteProfile(pid: string): Promise<void>;
	mergeProfile(from: string, into: string): Promise<void>;
}

/** A change in Settings → Days: one of the two */
export interface DaysChange {
	readonly dayStart?: number;
	readonly weekStart?: 1 | 7;
}
