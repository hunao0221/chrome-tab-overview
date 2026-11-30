// Thumbnails live in IndexedDB keyed by URL, so they survive browser restarts; an LRU cap bounds the store.
const NAME = 'tab-overview-previews';
const STORE = 'previews';
const MAX_PREVIEWS = 500;
let database;

function openDatabase() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'url' }).createIndex('at', 'at');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      database = undefined;
      reject(request.error);
    };
  });
}

async function run(mode, action) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Preview storage aborted'));
  });
}

export const getPreview = (url) => run('readonly', (store) => store.get(url));
export const getAllPreviews = () => run('readonly', (store) => store.getAll());

export async function putPreview(entry) {
  try {
    await run('readwrite', (store) => store.put(entry));
  } catch (error) {
    if (!/quota/i.test(error.message)) throw error;
    await evict(Math.ceil(MAX_PREVIEWS / 4));
    await run('readwrite', (store) => store.put(entry));
  }
  const count = await run('readonly', (store) => store.count());
  if (count > MAX_PREVIEWS) await evict(count - MAX_PREVIEWS);
}

// Removes the `count` least recently captured entries.
function evict(count) {
  return run('readwrite', (store) => {
    const request = store.index('at').openCursor();
    let removed = 0;
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || removed >= count) return;
      cursor.delete();
      removed++;
      cursor.continue();
    };
    return request;
  });
}
