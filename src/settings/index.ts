/**
 * The Settings dialog, the same in every app (it needs keel/updates, keel/log, keel/sync and
 * keel/workspace's data, so it isn't in keel/ui): SettingsDialog with its fixed order (Appearance,
 * the app's sections, Devices, Data, App), SettingsSection for the app's own sections, DaysSection
 * for an app that counts days, and the parts on their own (AppSection, DataSection).
 */
export { default as AppSection } from './AppSection.svelte';
export { default as DataSection } from './DataSection.svelte';
export { default as NoProfile } from './NoProfile.svelte';
export { default as DaysSection } from './DaysSection.svelte';
export { default as SettingsDialog } from './SettingsDialog.svelte';
export { default as SettingsSection } from './SettingsSection.svelte';
export type { DataWorkspace, DaysChange } from './types';
export { KeelSettings, type KeelSettingsOptions, type KeelSettingValues, type SettingsFile, type UpdatesChoice } from './keel-settings.svelte';
