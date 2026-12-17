/**
 * UI basics shared by the apps: the top bar (AppHeader), a screen's back bar (PageBar), the empty
 * state, the theme (light or dark, `followTheme` + ThemeSetting), notices, error messages, keyboard shortcuts (with their help), the
 * modal dialog, the segmented choice and the keyboard-operated list. Each app has one `notices` and one `shortcuts` (Keel's
 * copy in the app's bundle).
 *
 * The components use the app's CSS variables: --surface, --text, --muted, --border,
 * --control-border, --accent, --accent-soft, --negative, and --focus (else --accent) and --tap (the least
 * height of something to tap; else 2.25rem, the apps' desktop value). Buttons get their look from the
 * app's own CSS (e.g. `.primary`).
 *
 * The parts work together: Modal counts open dialogs in `shortcuts`, ShortcutHelp lists
 * `shortcuts`, `showError` writes to `notices`. An app switches them together, not one by one.
 */
export { default as AppHeader } from './AppHeader.svelte';
export type { Tab } from './tab';
export { attempt } from './attempt';
export { default as EmptyState } from './EmptyState.svelte';
export { errorMessage } from './errors';
export { default as Modal } from './Modal.svelte';
export { default as OpenSourceLicenses } from './OpenSourceLicenses.svelte';
export { default as PageBar } from './PageBar.svelte';
export { default as NoticeMessage } from './NoticeMessage.svelte';
export { default as Notices } from './Notices.svelte';
export { default as UndoImportNotice } from './UndoImportNotice.svelte';
export { default as UpdateNotice } from './UpdateNotice.svelte';
export { INFO_MS, Notices as NoticeList, notices, showError, UNDO_MS, type Notice } from './notice-list.svelte';
export { touchFirst } from './pointer';
export { default as Segmented } from './Segmented.svelte';
export { default as SelectableList } from './SelectableList.svelte';
export { default as ShortcutHelp } from './ShortcutHelp.svelte';
export { default as StatusSwitch } from './StatusSwitch.svelte';
export { displayKeys, ShortcutRegistry, shortcuts, type Shortcut } from './shortcuts.svelte';
export { stopTouchDefaults } from './touch';
export { applyTheme, effectiveTheme, followTheme, isThemeChoice, THEME_CHOICES, type Theme, type ThemeChoice } from './theme.svelte';
export { default as ThemeSetting } from './ThemeSetting.svelte';
export { preventPinchZoom } from './zoom';
