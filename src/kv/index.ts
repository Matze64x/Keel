/**
 * Keel's key-value store in IndexedDB, used by keel/workspace, keel/log, keel/sync and keel/updates
 * (also in the service worker). It replaced the idb-keyval library and reads and writes exactly what
 * that did, because that data is on users' devices: the database "keyval-store" with its one object
 * store "keyval", values under out-of-line keys, the database created at version 1 with that store.
 * All apps on one origin (e.g. github.io) share it: every key is the app's own, with its prefix.
 *
 * One shared connection per page (or worker), opened on first use; Safari sometimes closes it on its
 * own, then the next use opens a new one.
 *
 * Based on idb-keyval by Jake Archibald (Apache-2.0; its notice is in src/licenses/texts and in every
 * app's third-party notices, see keel-licenses).
 */

export const DB_NAME = 'keyval-store';
export const STORE_NAME = 'keyval';

/** A request's (or a transaction's) outcome as a promise */
export function promisifyRequest<T = undefined>(request: IDBRequest<T> | IDBTransaction): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if ('oncomplete' in request) {
			request.oncomplete = () => resolve(undefined as T);
			request.onabort = request.onerror = () => reject(request.error);
		} else {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		}
	});
}

/** Runs `use` with the object store in a new transaction */
export type UseStore = <T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => T | PromiseLike<T>) => Promise<T>;

/**
 * A connection of its own to the store (keel/workspace: one per storage, so its tests can give each
 * one a fresh IndexedDB). Everything else shares `defaultStore`.
 */
export function createStore(): UseStore {
	let opening: Promise<IDBDatabase> | undefined;
	const database = (): Promise<IDBDatabase> => {
		if (opening) return opening;
		const request = indexedDB.open(DB_NAME);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
		const promise = promisifyRequest(request);
		opening = promise;
		promise.then(
			(db) => {
				db.onclose = () => {
					if (opening === promise) opening = undefined;
				};
			},
			() => {
				if (opening === promise) opening = undefined;
			},
		);
		return promise;
	};
	return (mode, use) => database().then((db) => use(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME)));
}

let shared: UseStore | undefined;
const defaultStore: UseStore = (mode, use) => (shared ??= createStore())(mode, use);

export function get<T = unknown>(key: IDBValidKey, store: UseStore = defaultStore): Promise<T | undefined> {
	return store('readonly', (os) => promisifyRequest(os.get(key) as IDBRequest<T | undefined>));
}

export function set(key: IDBValidKey, value: unknown, store: UseStore = defaultStore): Promise<void> {
	return store('readwrite', (os) => {
		os.put(value, key);
		return promisifyRequest(os.transaction);
	});
}

export function del(key: IDBValidKey, store: UseStore = defaultStore): Promise<void> {
	return store('readwrite', (os) => {
		os.delete(key);
		return promisifyRequest(os.transaction);
	});
}

/** Reads, changes and writes a value in one transaction */
export function update<T = unknown>(key: IDBValidKey, change: (old: T | undefined) => T, store: UseStore = defaultStore): Promise<void> {
	return store(
		'readwrite',
		(os) =>
			new Promise<void>((resolve, reject) => {
				// (no await between the read and the write: the transaction would end in between)
				const request = os.get(key) as IDBRequest<T | undefined>;
				request.onsuccess = () => {
					try {
						os.put(change(request.result), key);
						resolve(promisifyRequest(os.transaction));
					} catch (e) {
						reject(e);
					}
				};
				request.onerror = () => reject(request.error);
			}),
	);
}
