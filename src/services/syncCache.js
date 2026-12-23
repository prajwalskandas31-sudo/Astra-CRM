/**
 * This browser's copy of the last server sync, so opening the CRM does not download every record again.
 *
 * A full download for an Admin is 160,000+ leads (about 160 MB of JSON, 15 MB over the wire). Without a copy,
 * every morning's first open fetched all of it, and a dropped connection restarted it from zero: 2 to 15
 * minutes of "loading" on a mobile connection (23 Dec 2026). With the copy, the screens fill from this browser
 * at once and only the changes since the copy's cursor come from the server.
 *
 * Stored in IndexedDB, per user and per set of collections:
 *   <key>#full    the last full download, as the server's JSON bytes (a Blob: no huge string copies)
 *   <key>#d#<n>   each later pull that changed something: {from, to, text}, applied in order on load
 *   <key>#meta    {cursor, epoch, next}: the cursor the stored copy reaches, the data epoch, next delta number
 * A pull is only added when it starts where the stored chain ends (another tab may have moved it on), and a
 * load stops at the first gap, so the copy is never ahead of or out of order with the server. The next full
 * download (the hourly safety re-download included) replaces everything. Signing out deletes the whole cache.
 * Every function here is best-effort: on any error the CRM simply downloads from the server as before.
 */

const DB_NAME = 'crm-sync-cache';
const STORE = 'entries';
const MAX_DELTAS = 500;   // more than this since the last full download: stop adding (the next full one resets)

let dbPromise = null;
const openDb = () => {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no IndexedDB')); return; }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
};

const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error || new Error('aborted'));
});
const result = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const pad = (n) => String(n).padStart(8, '0');
const deltaRange = (key) => IDBKeyRange.bound(`${key}#d#`, `${key}#d#\uffff`);

/** Cache key: who is signed in and which collections (a different list means a different download). */
export const cacheKey = (userId, namesKey, skipPoolKey) => `${userId}|${namesKey}|${skipPoolKey}`;

/**
 * The stored copy: {full: parsed full body, deltas: [parsed bodies in order], cursor, epoch}, or null.
 * Every entry was added only where the chain ended (in the same transaction that moved the stored cursor), and the
 * stretches between entries held nothing for this user, so applying them all in order reaches meta.cursor.
 */
export async function loadSyncCache(key) {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const [meta, fullBlob, deltas] = await Promise.all([
      result(store.get(`${key}#meta`)), result(store.get(`${key}#full`)), result(store.getAll(deltaRange(key))),
    ]);
    if (!meta || !fullBlob) return null;
    const full = JSON.parse(await fullBlob.text());
    if (!full || !full.full || typeof full.cursor !== 'number' || !(meta.cursor >= full.cursor)) return null;
    // keys sort by delta number: the order they were stored in
    return { full, deltas: deltas.map(d => JSON.parse(d.text)), cursor: meta.cursor, epoch: meta.epoch };
  } catch (e) {
    console.warn('CRM sync: cannot read the local copy; downloading from the server', e);
    return null;
  }
}

/** Replace the stored copy with a full download (`blob`: the server's JSON bytes). */
export async function saveFullSync(key, blob, cursor, epoch) {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    store.delete(deltaRange(key));
    store.put(blob, `${key}#full`);
    store.put({ cursor, epoch: epoch ?? null, next: 0 }, `${key}#meta`);
    await done(tx);
  } catch (e) {
    console.warn('CRM sync: cannot keep a local copy', e);
  }
}

/**
 * Add a pull to the stored chain, if it starts where the chain ends (from = the stored cursor).
 * `text` null: the pull held nothing for this user, so only the stored cursor moves on to `to`.
 */
export async function appendDeltaSync(key, from, to, text) {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const req = store.get(`${key}#meta`);
    req.onsuccess = () => {
      const meta = req.result;
      if (!meta || meta.cursor !== from) return;   // nothing stored, or another tab moved the chain on
      if (text == null) {
        store.put({ ...meta, cursor: to }, `${key}#meta`);
        return;
      }
      if (meta.next >= MAX_DELTAS) return;   // the next full download starts a new chain
      store.put({ from, to, text }, `${key}#d#${pad(meta.next)}`);
      store.put({ ...meta, cursor: to, next: meta.next + 1 }, `${key}#meta`);
    };
    await done(tx);
  } catch (e) {
    console.warn('CRM sync: cannot update the local copy', e);
  }
}

/** Delete every stored copy (sign-out: another person may use this browser next). */
export async function clearSyncCache() {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await done(tx);
  } catch {
    // nothing stored, or IndexedDB unavailable
  }
}
