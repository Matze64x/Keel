/**
 * Files: in the desktop app (Tauri) dialogs, reading and writing, the data folder and the window
 * closing; in the browser handing a file to the user (download or share sheet). Text and binary
 * files (`readFileBytes`, `writeFileBytes`; `saveFile` takes bytes or a Blob). The Rust side is the
 * keel crate's (commands `read_file`, `write_file`, `read_file_bytes`, `write_file_bytes`,
 * `file_exists`, `data_location`).
 */
export { requestPersistentStorage, saveFile, type FileContents } from './files';
export { dataLocation, DesktopFiles, fileExists, fileNameOf, isDesktop, onWindowClose, readFile, readFileBytes, writeFile, writeFileBytes, type DesktopFilesOptions } from './tauri';
export { backupPathProblem } from './paths';
export { keelLink, KeelLink, KeelTransport, KeelUnavailableError, KEEL_WAIT_MS, type KeelMode } from './keel-link';
