// Existing installations have one thumbnail map per bridge. A slot record
// overrides its legacy entry, including an explicit null for a cleared slot.
const pictureSlotKey = (key, n) => `${key}:slot:${n}`;

function readObject(raw) {
  try {
    const entry = JSON.parse(raw);
    return entry && typeof entry === 'object' && !Array.isArray(entry)
      ? entry
      : null;
  } catch {
    return null; // A malformed cache record can be replaced by the next capture.
  }
}

export const legacyPictures = (key) =>
  readObject(localStorage.getItem(key)) ?? {};
export function readPictureSlot(key, n, legacy) {
  const raw = localStorage.getItem(pictureSlotKey(key, n));
  if (raw !== null) return readObject(raw);
  const entry = (legacy ?? legacyPictures(key))[n];
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    ? entry
    : null;
}

// Call inside the shared writer transaction. Keep untouched legacy slots.
export function writePictureSlot(
  key,
  n,
  picture,
  legacy = legacyPictures(key),
) {
  const slot = pictureSlotKey(key, n);
  const text = JSON.stringify(picture);
  try {
    localStorage.setItem(slot, text);
  } catch (error) {
    // A full legacy cache may only have room for an in-place replacement.
    if (
      error.name !== 'QuotaExceededError' ||
      !legacy[n] ||
      localStorage.getItem(slot) !== null
    )
      throw error;
    const replacement = { ...legacy, [n]: picture };
    localStorage.setItem(key, JSON.stringify(replacement));
    legacy[n] = picture;
    return;
  }
  // Once the new entry is durable, retire the obsolete image bytes.
  if (Object.hasOwn(legacy, n)) {
    delete legacy[n];
    if (Object.keys(legacy).length)
      localStorage.setItem(key, JSON.stringify(legacy));
    else localStorage.removeItem(key);
  }
}

// The shared counter is independent of localStorage's thumbnail quota.
// Opening early lets a capture enqueue its transaction when the request starts.
const DB_DEADLINE = 2000;
let db, opening;
function unavailable(error) {
  const failure = new Error('Picture database unavailable', { cause: error });
  failure.name = 'PictureDatabaseUnavailable';
  return failure;
}
function open() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new Error('Picture database open timed out'));
    }, DB_DEADLINE);
    let request;
    try {
      request = indexedDB.open('ghostjack-shot-order', 1);
    } catch (error) {
      clearTimeout(timer);
      reject(unavailable(error));
      return;
    }
    request.onupgradeneeded = () => request.result.createObjectStore('bridges');
    request.onsuccess = () => {
      if (expired) return request.result.close();
      clearTimeout(timer);
      db = request.result;
      db.onversionchange = () => {
        db.close();
        db = opening = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(unavailable(request.error));
    };
  }).catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}
open().catch(() => {});

async function withPictureCounter(key, operation, withoutDatabase) {
  let connection = db;
  if (!connection) {
    try {
      connection = await open();
    } catch (error) {
      if (withoutDatabase && error.name === 'PictureDatabaseUnavailable')
        return withoutDatabase();
      throw error;
    }
  }
  return new Promise((resolve, reject) => {
    const tx = connection.transaction('bridges', 'readwrite');
    const timer = setTimeout(() => {
      try {
        tx.abort();
      } catch {
        // The transaction may have finished just as the deadline expired.
      }
      reject(new Error('Picture transaction timed out'));
    }, DB_DEADLINE);
    const store = tx.objectStore('bridges');
    const get = store.get(key);
    let result;
    get.onsuccess = () => {
      try {
        result = operation(store, get.result ?? 0);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
    tx.oncomplete = () => {
      clearTimeout(timer);
      resolve(result);
    };
    tx.onabort = () => {
      clearTimeout(timer);
      reject(tx.error ?? new Error('Picture transaction aborted'));
    };
  });
}

export const reservePictureOrder = (key) =>
  withPictureCounter(key, (store, last) => {
    // The order database can be cleared independently of the pictures.
    // Rebase while holding the counter transaction before issuing a value.
    const legacy = legacyPictures(key);
    for (let n = 1; n <= 9; n++) {
      const order = readPictureSlot(key, n, legacy)?.order;
      if (Number.isSafeInteger(order)) last = Math.max(last, order);
    }
    const next = last + 1;
    store.put(next, key);
    return next;
  }).catch(() => null);

// A clear can precede the first durable picture while localStorage is full.
// Keep at most one deferred edit per slot in the same database that orders
// writers. Every merge reads these records before considering held captures.
const deferredEdits = new Map();
const editJournalKey = (key) => `edits:${key}`;
export const deferredPictureEdit = (key, n) => deferredEdits.get(key)?.[n];
export function deferPictureEdit(key, n, edit, store) {
  if (!store) return false; // Web Locks alone cannot make a new record durable.
  const records = { ...deferredEdits.get(key), [n]: edit };
  store.put(records, editJournalKey(key));
  deferredEdits.set(key, records);
  return true;
}

// The callback runs after other tabs' readwrite transactions finish, with
// their deferred clears available even after the tab that made them closes.
export const serializePictureWrite = (key, write, webLocked = false) =>
  withPictureCounter(
    editJournalKey(key),
    (store, records) => {
      deferredEdits.set(key, records || {});
      return write(store);
    },
    webLocked ? write : undefined,
  );

// A page outside a secure context may have IndexedDB without Web Locks.
// The same readwrite store can serialize a short, synchronous reservation.
export const withBrowserWriteLock = (key, write) =>
  navigator.locks
    ? navigator.locks.request(key, write)
    : withPictureCounter(key, write);
