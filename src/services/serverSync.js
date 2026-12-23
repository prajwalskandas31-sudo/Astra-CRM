/**
 * Server sync for the CRM's shared data (leads, sales, assignments, settings, ...).
 *
 * Screens keep working with plain React state; this hook keeps that state equal to the server's
 * copy so every user sees the same data:
 *  - pull: every few seconds, ask /api/sync what changed since the last cursor and merge it in
 *  - push: shortly after the state changes, send only the records that differ from the last
 *    server-confirmed version (and the ids that disappeared, as deletes)
 * The server decides per record who may see and change what; anything it rejects is reverted by
 * re-downloading the collection.
 * On open, the screens fill from this browser's copy of the last sync (syncCache.js) when there is one, and
 * the first pull only asks for what changed since; the full download is the fallback and the safety re-download.
 */
import { useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from './backendConfig';
import { appendDeltaSync, cacheKey, loadSyncCache, saveFullSync } from './syncCache';

const POLL_MS = 5000;
const HIDDEN_POLL_MS = 30000;
// The safety re-download reads every record again (16-28 MB for an Admin, and seconds of frozen screen while
// 160,000 leads are compared), so it waits until the tab is in the background or the user has stopped touching
// it; after FULL_RESYNC_MAX_MS it runs anyway. Every 10 minutes was too often: on 22 Dec 2026 prod served 4,916
// full downloads (2.6 GB), and each one froze that user's screen. Edits, deletes and reassignments arrive with
// the pulls in between; the re-download only catches team and permission changes.
const FULL_RESYNC_MS = 60 * 60 * 1000;
const IDLE_MS = 60 * 1000;
const FULL_RESYNC_MAX_MS = 4 * 60 * 60 * 1000;
const PUSH_DEBOUNCE_MS = 600;
const RENDER_WAIT_MS = 10000;         // longest a push waits for the screens to take in a pull
const MASS_DELETE_MIN = 200;          // deleting more than this many records of one list
const MASS_DELETE_SHARE = 0.2;        // and more than this share of it
const MASS_DELETE_CONFIRM_MS = 15000; // must still be true this long after first seen before it is sent
const PUSH_CHUNK = 2000;            // records per request (the server accepts up to 5000)
const PUSH_CHUNK_CHARS = 8_000_000;  // and roughly this much JSON (nginx accepts 25 MB)

// JSON of each record object, cached by identity: React state keeps unchanged records as the same
// objects, so a change to one lead only re-serializes that lead.
const jsonCache = new WeakMap();
const toJson = (doc) => {
  if (doc && typeof doc === 'object') {
    let json = jsonCache.get(doc);
    if (json === undefined) {
      json = JSON.stringify(doc);
      jsonCache.set(doc, json);
    }
    return json;
  }
  return JSON.stringify(doc);
};

/** State value -> {id: doc} as stored on the server. */
const toDocs = (spec, value) => {
  const docs = new Map();
  if (spec.kind === 'map') {
    Object.entries(value || {}).forEach(([key, v]) => docs.set(key, { id: key, value: v }));
  } else {
    (value || []).forEach(item => {
      if (!item || typeof item !== 'object') return;
      const id = item.id ?? (spec.key ? spec.key(item) : undefined);
      if (typeof id !== 'string' || !id) return;
      docs.set(id, item.id === id ? item : { ...item, id });
    });
  }
  return docs;
};

// The server's data epoch changes when its data is reset (backend/reset_data.py). This browser's cached
// records predate a new epoch, so they are replaced by the server's copy, never uploaded to it.
const EPOCH_KEY = 'crm_data_epoch';
const storedEpoch = () => { try { return localStorage.getItem(EPOCH_KEY); } catch { return null; } };
const isNewEpoch = (epoch) => !!epoch && storedEpoch() !== epoch;
const saveEpoch = (epoch) => { try { if (epoch) localStorage.setItem(EPOCH_KEY, epoch); } catch { /* cache only */ } };

/** List state -> {id: doc} for just the given server docs' ids. */
const localDocsFor = (spec, list, docs) => {
  const wanted = new Set(docs.map(d => d.id));
  const found = new Map();
  if (!wanted.size || !Array.isArray(list)) return found;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = item.id ?? (spec.key ? spec.key(item) : undefined);
    if (wanted.has(id)) {
      found.set(id, item.id === id ? item : { ...item, id });
      if (found.size === wanted.size) break;
    }
  }
  return found;
};

// List records already known to equal their server copy. React state keeps unchanged records as the same
// objects, so the change check skips them without comparing anything; a changed record is a new object.
const confirmedSame = new WeakSet();

const fromDocs = (spec, docs) => {
  if (spec.kind === 'map') {
    const obj = {};
    docs.forEach(d => { obj[d.id] = d.value; });
    return obj;
  }
  return docs;
};

/**
 * @param collections {name: {value, setValue, kind: 'list'|'map', key?, canWrite: bool,
 *                     keepWhenServerEmpty?: bool, importLocal?: bool, defaultIds?: Set, defaults?: object}}
 *   keepWhenServerEmpty: config with built-in defaults; kept (and published by a Super Admin) until the server has some
 *   importLocal: on a brand-new server, the Super Admin's browser uploads the records it held locally
 *   defaultIds: demo records that are never uploaded; defaults (maps): values for keys the server lacks
 *   skipPool: leave the records with no owner (the unassigned lead pool, 100,000+ after a bulk upload) on the
 *     server; screens read their counts from /api/leads/pool instead
 * @param options {enabled, token, userId, isSuperAdmin, onRejected(name, rejections), controlRef}
 *   controlRef.current is set to {pullNow()} so a screen can fetch a server-side change right away
 *   userId: the signed-in user; keys this browser's copy of the data (none is kept without it)
 * @returns {loaded, problem}: loaded once the first full download is applied; problem is a short text while
 *   this browser cannot load from or save to the server (shown to the user, so a change is never lost silently)
 */
export const useServerSync = (collections, { enabled, token, userId, isSuperAdmin, onRejected, controlRef }) => {
  const specsRef = useRef(collections);
  specsRef.current = collections;
  // Counts renders: specsRef holds the values of the latest render, so a render after a pull means the screens
  // (and specsRef) have the pulled records
  const renders = useRef(0);
  renders.current += 1;
  const optsRef = useRef({ token, isSuperAdmin, onRejected });
  optsRef.current = { token, isSuperAdmin, onRejected };

  const state = useRef({ cursor: 0, baselines: {}, ready: false, pushing: false, pushAgain: false, pulling: false });
  const pushTimer = useRef(null);
  const [loaded, setLoaded] = useState(false);
  const [problem, setProblemState] = useState('');
  const problemRef = useRef('');
  const setProblem = (text) => { if (problemRef.current !== text) { problemRef.current = text; setProblemState(text); } };
  const health = useRef({ pullFailures: 0, pushFailed: false, startedAt: 0 });
  const updateProblem = () => {
    const h = health.current;
    const s = state.current;
    if (h.pushFailed) setProblem('Your latest changes have not reached the server yet. Retrying…');
    else if (h.pullFailures >= 3) setProblem('Cannot reach the server. Changes are not being saved; check the internet connection.');
    else if (!s.ready && h.startedAt && Date.now() - h.startedAt > 20000) setProblem('Still loading data from the server. Changes made now are not saved yet.');
    else setProblem('');
  };
  const names = Object.keys(collections);
  const namesKey = names.join(',');
  const skipPoolKey = names.filter(n => collections[n].skipPool).join(',');
  const localKey = userId ? cacheKey(userId, namesKey, skipPoolKey) : null;

  const headers = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${optsRef.current.token}` });

  // A pull updates the baselines at once, but the screens only get the new records on React's next render (seconds
  // with 200,000 leads). A push in between would compare the OLD screen data with the NEW baselines and send every
  // missing record as a delete (12 Dec 2026: a fresh sign-in deleted all 200,000 test leads, then re-created them)
  // or send old copies back over newer ones. So no push runs until a render has happened since the last pull
  // (at most RENDER_WAIT_MS, in case a pull changed nothing and React skipped the render).
  const markUnrendered = () => {
    const s = state.current;
    if (s.pulledAtRender === undefined) s.pulledAtRender = renders.current;
    s.pulledAt = Date.now();
  };
  const waitingForRender = () => {
    const s = state.current;
    if (s.pulledAtRender === undefined) return false;
    if (renders.current > s.pulledAtRender || Date.now() - s.pulledAt > RENDER_WAIT_MS) {
      s.pulledAtRender = undefined;
      return false;
    }
    return true;
  };

  const applyPull = (body) => {
    const s = state.current;
    const resetOnServer = isNewEpoch(body.epoch);
    names.forEach(name => {
      const spec = specsRef.current[name];
      const change = body.collections?.[name];
      if (!change) return;
      const baseline = s.baselines[name] || (s.baselines[name] = new Map());

      if (body.full) {
        const serverDocs = change.items || [];
        // Records the server kept back (the unassigned pool) mean the collection is NOT empty on the server: never
        // treat it as a brand-new server and upload this browser's own old copy
        const serverEmpty = serverDocs.length === 0 && !change.hidden;
        if (serverEmpty && spec.keepWhenServerEmpty) {
          // Nothing shared yet: keep this browser's defaults; a Super Admin publishes them below
          baseline.clear();
          return;
        }
        if (serverEmpty && spec.importLocal && optsRef.current.isSuperAdmin && !resetOnServer) {
          // First start on the server: the Super Admin's browser uploads what it held locally
          baseline.clear();
          if (spec.defaultIds) {
            spec.setValue(prev => (Array.isArray(prev) ? prev.filter(i => !spec.defaultIds.has(i?.id)) : prev));
          }
          return;
        }
        baseline.clear();
        if (spec.kind !== 'map') {
          // Lists (leads: 120,000+ for an Admin): keep every record that equals the server's copy as the SAME
          // object, and leave the state alone when nothing differs. Swapping in a fresh copy of every lead froze
          // the screen for about a second and held two full copies in memory (17 Dec 2026).
          const prevList = Array.isArray(spec.value) ? spec.value : [];
          const localById = new Map();
          for (const item of prevList) {
            if (item && typeof item === 'object' && typeof item.id === 'string' && item.id) localById.set(item.id, item);
          }
          // Same count, unique ids, and every server record equal to a local one = the same set (the order the server
          // lists them in does not matter to the screens)
          let changed = serverDocs.length !== prevList.length || localById.size !== prevList.length;
          const next = serverDocs.map(d => {
            const json = toJson(d);
            baseline.set(d.id, json);
            const mine = localById.get(d.id);
            if (mine && toJson(mine) === json) {
              confirmedSame.add(mine);
              return mine;
            }
            changed = true;
            return d;
          });
          if (!changed) return;  // nothing differs: the screens keep their data and do not re-render
          markUnrendered();
          spec.setValue(next);
          return;
        }
        serverDocs.forEach(d => baseline.set(d.id, toJson(d)));
        const value = fromDocs(spec, serverDocs);
        markUnrendered();
        spec.setValue(spec.defaults ? { ...spec.defaults, ...value } : value);
        return;
      }

      const items = change.items || [];
      const deleted = new Set(change.deleted || []);
      if (!items.length && !deleted.size) return;
      markUnrendered();
      spec.setValue(prev => {
        // Only the local copies of the incoming records are needed (not a lookup of every record: that took
        // about a second per poll with 200,000 leads)
        const local = spec.kind === 'map' ? toDocs(spec, prev) : localDocsFor(spec, prev, items);
        const incoming = new Map();
        items.forEach(d => {
          const mine = local.get(d.id);
          // Edited here and not yet pushed: keep ours, it is sent next and wins
          const unpushed = mine && toJson(mine) !== baseline.get(d.id);
          baseline.set(d.id, toJson(d));
          if (!unpushed) incoming.set(d.id, d);
        });
        deleted.forEach(id => baseline.delete(id));
        if (spec.kind === 'map') {
          const next = { ...(prev || {}) };
          deleted.forEach(id => { delete next[id]; });
          incoming.forEach(d => { next[d.id] = d.value; });
          return next;
        }
        const list = Array.isArray(prev) ? prev : [];
        const kept = list
          .filter(item => !deleted.has(item?.id ?? (spec.key ? spec.key(item) : undefined)))
          .map(item => {
            const id = item?.id ?? (spec.key ? spec.key(item) : undefined);
            const replacement = incoming.get(id);
            if (replacement) incoming.delete(id);
            return replacement || item;
          });
        return [...incoming.values(), ...kept];  // new records first, like the screens add them
      });
    });
    s.cursor = body.cursor;
    if (body.full) saveEpoch(body.epoch);
  };

  const pull = async (full = false) => {
    const s = state.current;
    if (s.pulling) return;
    s.pulling = true;
    try {
      const since = full ? 0 : s.cursor;
      const skip = skipPoolKey ? `&skipPool=${encodeURIComponent(skipPoolKey)}` : '';
      const res = await fetch(`${API_BASE_URL}/sync?collections=${encodeURIComponent(namesKey)}&since=${since}${skip}`, { headers: headers() });
      if (res.status === 401) {
        // The server ended this session (expired, signed out elsewhere, or IP Guard): sign this browser out
        let detail = '';
        try { detail = (await res.json()).detail || ''; } catch { /* not JSON */ }
        window.dispatchEvent(new CustomEvent('crm-session-ended', { detail }));
        health.current.pullFailures += 1;
        return;
      }
      if (!res.ok) { health.current.pullFailures += 1; return; }
      // The raw bytes are kept for this browser's copy: a full download as a Blob (no second 160 MB string)
      const blob = full ? await res.blob() : null;
      const text = full ? null : await res.text();
      const body = JSON.parse(full ? await blob.text() : text);
      health.current.pullFailures = 0;
      if (!body.full && isNewEpoch(body.epoch)) {
        // Reset while this tab was open: reload everything from the server before pushing anything
        s.needFull = true;
        return;
      }
      const from = s.cursor;
      applyPull(body);
      const key = s.localKey;
      if (key && state.current === s) {
        if (body.full) saveFullSync(key, blob, body.cursor, body.epoch);
        else {
          const changed = Object.values(body.collections || {}).some(c => c.items?.length || c.deleted?.length);
          // Nothing for this user since `from`: only the stored cursor moves on (no entry is added)
          if (changed || body.cursor !== from) appendDeltaSync(key, from, body.cursor, changed ? text : null);
        }
      }
      if (full && !s.ready) {
        s.ready = true;
        setLoaded(true);
        schedulePush(0);  // publish anything the first pull decided to keep (imports, defaults)
      }
    } catch {
      // offline: try again on the next tick
      health.current.pullFailures += 1;
    } finally {
      s.pulling = false;
      updateProblem();
    }
  };

  const push = async () => {
    const s = state.current;
    if (!s.ready || s.needFull) return;
    if (s.pushing) { s.pushAgain = true; return; }
    if (waitingForRender()) { schedulePush(250); return; }
    const pending = [];  // [name, doc|null, id]
    names.forEach(name => {
      const spec = specsRef.current[name];
      if (!spec.canWrite) return;
      if (spec.keepWhenServerEmpty && !optsRef.current.isSuperAdmin && !(s.baselines[name]?.size)) return;
      const baseline = s.baselines[name] || (s.baselines[name] = new Map());
      if (spec.kind === 'map' || !Array.isArray(spec.value)) {
        const docs = toDocs(spec, spec.value);
        docs.forEach((doc, id) => {
          if (spec.defaultIds?.has(id) && !baseline.has(id)) return;  // demo data stays in this browser
          if (toJson(doc) !== baseline.get(id)) pending.push([name, doc, id]);
        });
        baseline.forEach((_, id) => { if (!docs.has(id)) pending.push([name, null, id]); });
        return;
      }
      // Lists (leads can be 200,000+): one pass, unchanged records skipped by identity
      let inBaseline = 0;
      for (const item of spec.value) {
        if (!item || typeof item !== 'object') continue;
        const id = item.id ?? (spec.key ? spec.key(item) : undefined);
        if (typeof id !== 'string' || !id) continue;
        const base = baseline.get(id);
        if (base !== undefined) inBaseline += 1;
        if (confirmedSame.has(item) && base !== undefined) continue;
        if (spec.defaultIds?.has(id) && base === undefined) continue;  // demo data stays in this browser
        const doc = item.id === id ? item : { ...item, id };
        if (toJson(doc) === base) { if (doc === item) confirmedSame.add(item); }
        else pending.push([name, doc, id]);
      }
      if (inBaseline !== baseline.size) {
        // Something was removed (or listed twice): only now collect every id to find which
        const present = new Set();
        spec.value.forEach(item => {
          const id = item && typeof item === 'object' ? (item.id ?? (spec.key ? spec.key(item) : undefined)) : undefined;
          if (typeof id === 'string' && id) present.add(id);
        });
        const removed = [];
        baseline.forEach((_, id) => { if (!present.has(id)) removed.push(id); });
        // Second guard: deleting a large share of a list is only sent when a later check (15 s on) still finds it
        // gone, so a screen that was briefly empty can never wipe the server
        const mass = removed.length > MASS_DELETE_MIN && removed.length > baseline.size * MASS_DELETE_SHARE;
        const seen = (s.massDelete || (s.massDelete = {}))[name];
        if (mass && !(seen && Date.now() - seen >= MASS_DELETE_CONFIRM_MS)) {
          if (!seen) s.massDelete[name] = Date.now();
          console.warn(`CRM sync: holding ${removed.length} ${name} deletions until they are confirmed`);
        } else {
          delete s.massDelete[name];
          removed.forEach(id => pending.push([name, null, id]));
        }
      } else if (s.massDelete) {
        delete s.massDelete[name];
      }
    });
    if (!pending.length) return;

    s.pushing = true;
    let needFullRestore = false;   // a refusal without the server's copy (an older server, or no usable id)
    const refused = [];            // [name, rejection with .current]
    let failed = false;
    try {
      const chunks = [];
      let current = [], size = 0;
      pending.forEach(entry => {
        const entrySize = entry[1] ? toJson(entry[1]).length : 50;
        if (current.length && (current.length >= PUSH_CHUNK || size + entrySize > PUSH_CHUNK_CHARS)) {
          chunks.push(current);
          current = []; size = 0;
        }
        current.push(entry);
        size += entrySize;
      });
      if (current.length) chunks.push(current);
      for (const chunk of chunks) {
        const payload = {};
        chunk.forEach(([name, doc, id]) => {
          const c = payload[name] || (payload[name] = { upserts: [], deletes: [] });
          if (doc) c.upserts.push(doc); else c.deletes.push(id);
        });
        const res = await fetch(`${API_BASE_URL}/sync`, { method: 'POST', headers: headers(), body: JSON.stringify({ collections: payload }) });
        if (!res.ok) { console.warn('CRM sync: push failed', res.status); failed = true; break; }
        const body = await res.json();
        chunk.forEach(([name, doc, id]) => {
          if (!(body.saved?.[name] || []).includes(id)) return;
          const baseline = s.baselines[name];
          if (doc) baseline.set(id, toJson(doc)); else baseline.delete(id);
        });
        Object.entries(body.rejected || {}).forEach(([name, list]) => {
          if (list.length) {
            console.warn(`CRM sync: ${list.length} ${name} change(s) refused by the server:`, list[0]?.reason);
            optsRef.current.onRejected?.(name, list);
            list.forEach(r => {
              if (typeof r?.id === 'string' && r.id && 'current' in r) refused.push([name, r]);
              else needFullRestore = true;
            });
          }
        });
      }
    } catch {
      // offline: the diff is recomputed and retried on the next change or tick
      failed = true;
    } finally {
      s.pushing = false;
      health.current.pushFailed = failed;
      updateProblem();
    }
    // Put back the server's version of what was refused: just those records when the server sent them (a full
    // download was 16-28 MB for an Admin and froze the screen; lead assignment refusals triggered it all day)
    if (needFullRestore) await pull(true);
    else if (refused.length) restoreRefused(refused);
    if (s.pushAgain) { s.pushAgain = false; schedulePush(); }
  };

  /** Refused records -> the server's copy (rejection.current), or gone when it is null / an unassigned lead
   *  this browser leaves on the server. Baseline and screens both, so the next push does not resend them. */
  const restoreRefused = (refused) => {
    const s = state.current;
    const byName = new Map();
    refused.forEach(([name, r]) => {
      const spec = specsRef.current[name];
      if (!spec) return;
      const keep = r.current && !(r.pool && spec.skipPool) ? { ...r.current, id: r.id } : null;
      const baseline = s.baselines[name] || (s.baselines[name] = new Map());
      if (keep) baseline.set(r.id, toJson(keep)); else baseline.delete(r.id);
      (byName.get(name) || byName.set(name, new Map()).get(name)).set(r.id, keep);
    });
    if (!byName.size) return;
    markUnrendered();
    byName.forEach((docs, name) => {
      const spec = specsRef.current[name];
      spec.setValue(prev => {
        if (spec.kind === 'map') {
          const next = { ...(prev || {}) };
          docs.forEach((doc, id) => { if (doc) next[id] = doc.value; else delete next[id]; });
          return next;
        }
        const list = Array.isArray(prev) ? prev : [];
        const left = new Map(docs);
        const next = [];
        for (const item of list) {
          const id = item?.id ?? (item && spec.key ? spec.key(item) : undefined);
          if (!left.has(id)) { next.push(item); continue; }
          const doc = left.get(id);
          left.delete(id);
          if (doc) next.push(doc);
        }
        const added = [...left.values()].filter(Boolean);   // refused deletes of records no longer on screen
        return added.length ? [...added, ...next] : next;
      });
    });
  };

  const schedulePush = (delay = PUSH_DEBOUNCE_MS) => {
    clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(push, delay);
  };

  // Start, poll, and periodically re-download everything (picks up team changes)
  useEffect(() => {
    if (!enabled || !token) return undefined;
    const s0 = { cursor: 0, baselines: {}, ready: false, pushing: false, pushAgain: false, pulling: false, localKey };
    state.current = s0;
    health.current = { pullFailures: 0, pushFailed: false, startedAt: Date.now() };
    setLoaded(false);
    setProblem('');
    if (controlRef) controlRef.current = { pullNow: () => pull(false) };
    // This browser's copy first (seconds), then only what changed since it; with no usable copy, the full download.
    // `pulling` stays set meanwhile, so the first tick does not start a full download alongside.
    const start = async () => {
      if (localKey) {
        s0.pulling = true;
        try {
          const cached = await loadSyncCache(localKey);
          if (s0.stopped || state.current !== s0) return;   // signed out or switched user meanwhile
          if (cached && cached.epoch === storedEpoch()) {
            try {
              applyPull(cached.full);
              cached.deltas.forEach(applyPull);
              s0.cursor = cached.cursor;
              s0.ready = true;
              setLoaded(true);
              schedulePush(0);
            } catch (e) {
              console.warn('CRM sync: local copy unusable; downloading from the server', e);
              s0.baselines = {};
              s0.cursor = 0;
            }
          }
        } finally {
          s0.pulling = false;
        }
      }
      if (!s0.stopped && state.current === s0) await pull(!s0.ready);
    };
    start();
    let lastFull = Date.now();
    let lastInput = Date.now();
    const onInput = () => { lastInput = Date.now(); };
    const inputEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove'];
    inputEvents.forEach(e => window.addEventListener(e, onInput, { passive: true, capture: true }));
    const fullResyncDue = () => {
      const since = Date.now() - lastFull;
      if (since <= FULL_RESYNC_MS) return false;
      return document.hidden || Date.now() - lastInput > IDLE_MS || since > FULL_RESYNC_MAX_MS;
    };
    let timer;
    const tick = async () => {
      updateProblem();
      if (state.current.needFull) {
        state.current.needFull = false;
        lastFull = Date.now();
        await pull(true);
      } else if (state.current.ready) {
        await push();
        if (fullResyncDue()) { lastFull = Date.now(); await pull(true); }
        else await pull(false);
      } else {
        await pull(true);
      }
      timer = setTimeout(tick, document.hidden ? HIDDEN_POLL_MS : POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
    const onVisible = () => { if (!document.hidden) pull(false); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      // A pull still on its way (e.g. at sign-out) must not store its records after the cache was cleared
      s0.localKey = null;
      s0.stopped = true;
      if (controlRef) controlRef.current = null;
      setProblem('');
      clearTimeout(timer);
      clearTimeout(pushTimer.current);
      document.removeEventListener('visibilitychange', onVisible);
      inputEvents.forEach(e => window.removeEventListener(e, onInput, { capture: true }));
    };
  }, [enabled, token, namesKey, localKey]);

  // Push shortly after any synced state changes
  const values = names.map(n => collections[n].value);
  useEffect(() => {
    if (enabled && token && state.current.ready) schedulePush();
  }, [enabled, token, ...values]);  // eslint-disable-line react-hooks/exhaustive-deps

  return { loaded, problem };
};
