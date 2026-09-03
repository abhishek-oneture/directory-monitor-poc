// IndexedDB utility functions for persisting app state

const DB_NAME = "DirectoryMonitorPOC";
const DB_VERSION = 1;
const STORE_NAME = "appState";

let db = null;

/**
 * Initialize IndexedDB database
 */
export async function initDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      db = request.result;
      resolve(db);
    };

    request.onupgradeneeded = (event) => {
      const database = event.target.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME);
      }
    };
  });
}

/**
 * Save app state to IndexedDB
 */
export async function saveStateToIndexedDB(state) {
  if (!db) await initDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], "readwrite");
    const store = transaction.objectStore(STORE_NAME);

    // Convert Maps to objects for storage
    const stateToStore = {
      ...state,
      retryCount: state.retryCount
        ? Object.fromEntries(state.retryCount)
        : {},
      downloadRetryCount: state.downloadRetryCount
        ? Object.fromEntries(state.downloadRetryCount)
        : {},
      timestamp: Date.now(),
    };

    const request = store.put(stateToStore, "state");

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

/**
 * Restore app state from IndexedDB
 */
export async function restoreStateFromIndexedDB() {
  if (!db) await initDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], "readonly");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get("state");

    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const state = request.result;
      if (state) {
        // Convert objects back to Maps
        state.retryCount = new Map(
          Object.entries(state.retryCount || {})
        );
        state.downloadRetryCount = new Map(
          Object.entries(state.downloadRetryCount || {})
        );
      }
      resolve(state);
    };
  });
}

/**
 * Clear all stored state
 */
export async function clearStateFromIndexedDB() {
  if (!db) await initDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.clear();

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

/**
 * Save a FileSystemDirectoryHandle to IndexedDB under a dedicated key,
 * separate from the JSON-serializable "state" blob.
 */
export async function saveDirectoryHandle(handle) {
  if (!db) await initDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.put(handle, "directoryHandle");

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

/**
 * Retrieve the persisted FileSystemDirectoryHandle, if any.
 */
export async function getDirectoryHandle() {
  if (!db) await initDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], "readonly");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get("directoryHandle");

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result || null);
  });
}

/**
 * Remove the persisted directory handle.
 */
export async function clearDirectoryHandle() {
  if (!db) await initDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.delete("directoryHandle");

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}
