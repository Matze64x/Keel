/**
 * Files: in the desktop app (Tauri) dialogs, reading and writing, the data folder and the window
 * closing; in the browser handing a file to the user (download or share sheet). The Rust side
 * (commands `read_file`, `write_file`, `file_exists`, `data_location`) is the app's.
 */
export { requestPersistentStorage, saveFile } from './files';
export { dataLocation, DesktopFiles, fileExists, fileNameOf, isDesktop, onWindowClose, readFile, writeFile, type DesktopFilesOptions } from './tauri';
