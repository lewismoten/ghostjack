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
let db, opening;
function open() {
  return (opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('ghostjack-shot-order', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('bridges');
    request.onsuccess = () => resolve((db = request.result));
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    opening = undefined;
    throw error;
  }));
}
open().catch(() => {});

async function withPictureCounter(key, operation, withoutDatabase) {
  let connection = db;
  if (!connection) {
    try {
      connection = await open();
    } catch (error) {
      if (withoutDatabase) return withoutDatabase();
      throw error;
    }
  }
  return new Promise((resolve, reject) => {
    const tx = connection.transaction('bridges', 'readwrite');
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
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error);
  });
}

export const reservePictureOrder = (key) =>
  withPictureCounter(key, (store, last) => {
    const next = last + 1;
    store.put(next, key);
    return next;
  }).catch(() => null);

// The callback runs after other tabs' readwrite transactions finish.
export const serializePictureWrite = (key, write, webLocked = false) =>
  withPictureCounter(key, write, webLocked ? write : undefined);
