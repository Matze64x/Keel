/** What Settings → Data needs of the app's Workspace (keel/workspace's Workspace has it) */
export interface DataWorkspace {
	readonly isDesktop: boolean;
	readonly backupPath: string | null;
	readonly backupError: string | null;
	chooseBackupFile(): Promise<void>;
	setBackupPath(path: string | null): Promise<void>;
	/** Which data set this is (null: none yet; it's made when the data first syncs) */
	readonly dataset: { readonly name: string } | null;
	renameDataset(name: string): Promise<void>;
}

/** A change in Settings → Days: one of the two */
export interface DaysChange {
	readonly dayStart?: number;
	readonly weekStart?: 1 | 7;
}
