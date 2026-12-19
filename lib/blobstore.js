/**
 * Tiny IndexedDB hand-off so a PDF picked in the popup can be opened in the
 * viewer tab (same extension origin). Entries are read once and deleted.
 */

const DB_NAME = 'night-pdf';
const DB_VERSION = 2; // v1 had no key generator; v2 recreates the store
const STORE = 'handoff';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      // Start clean: the store is a short-lived mailbox, never long-term storage.
      if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE);
      db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function putFile(buffer, name) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const request = tx.objectStore(STORE).put({ buffer, name, at: Date.now() });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function takeFile(key) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(Number(key));
      request.onsuccess = () => {
        const value = request.result || null;
        if (value) store.delete(value.id);
        resolve(value);
      };
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}
