/**
 * UI basics shared by the apps: notices, error messages, keyboard shortcuts (with their help), the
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
export { attempt } from './attempt';
export { errorMessage } from './errors';
export { default as Modal } from './Modal.svelte';
export { default as NoticeMessage } from './NoticeMessage.svelte';
export { default as Notices } from './Notices.svelte';
export { INFO_MS, Notices as NoticeList, notices, showError, UNDO_MS, type Notice } from './notice-list.svelte';
export { touchFirst } from './pointer';
export { default as Segmented } from './Segmented.svelte';
export { default as SelectableList } from './SelectableList.svelte';
export { default as ShortcutHelp } from './ShortcutHelp.svelte';
export { displayKeys, ShortcutRegistry, shortcuts, type Shortcut } from './shortcuts.svelte';
export { stopTouchDefaults } from './touch';
export { preventPinchZoom } from './zoom';
