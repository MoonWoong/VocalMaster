/**
 * M's Record — VocalMaster Firebase Firestore Sync Module
 * - Zero-build CDN ESM integration (Firebase Web Modular SDK v11.4.0)
 * - Uses dedicated database ID from ./firebase-applet-config.json
 * - Catalog: vocalmaster_catalog/main (auto-seed from window.VOCAL_DATA if empty, fallback on error/offline)
 * - Personal state: vocalmaster_state/default (real-time onSnapshot sync + one-time localStorage migration)
 * - Login-free personal app (no Auth UI)
 */
import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  runTransaction,
  onSnapshot,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';

const CATALOG_COLLECTION = 'vocalmaster_catalog';
const CATALOG_DOC_ID = 'main';
const CATALOG_PATH = `${CATALOG_COLLECTION}/${CATALOG_DOC_ID}`;

const STATE_COLLECTION = 'vocalmaster_state';
const STATE_DOC_ID = 'default';
const STATE_PATH = `${STATE_COLLECTION}/${STATE_DOC_ID}`;

const MAX_MEMO_LEN = 2000;
const KEY_MIN = -6;
const KEY_MAX = 6;

const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

function buildErrorInfo(error, operationType, path) {
  return {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path: path ?? null,
    authInfo: {
      userId: null,
      email: null,
      emailVerified: false,
      isAnonymous: false,
      tenantId: null,
      providerInfo: []
    }
  };
}

function handleFirestoreError(error, operationType, path, shouldThrow = false) {
  const errInfo = buildErrorInfo(error, operationType, path);
  console.error('[VocalMaster Firestore Error]', JSON.stringify(errInfo));
  if (shouldThrow) {
    throw new Error(JSON.stringify(errInfo));
  }
  return errInfo;
}

function calcSongCount(songs) {
  if (!Array.isArray(songs)) return 0;
  return songs.reduce((sum, s) => sum + (Number(s && s.songCount) || 1), 0);
}

const ENTITY_MAP = Object.freeze({
  '&amp;': '&',
  '&#x27;': "'",
  '&#39;': "'",
  '&quot;': '"',
  '&lt;': '<',
  '&gt;': '>',
  '&nbsp;': ' '
});
const ENTITY_RE = /&(?:amp|#x27|#39|quot|lt|gt|nbsp);/gi;

function decodeEntities(val) {
  if (typeof val === 'string') {
    return val.replace(ENTITY_RE, (m) => ENTITY_MAP[m.toLowerCase()] ?? m);
  }
  if (Array.isArray(val)) return val.map(decodeEntities);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = decodeEntities(v);
    return out;
  }
  return val;
}

function normalizeCatalog(raw) {
  const decoded = decodeEntities(raw || {});
  const songs = Array.isArray(decoded.songs)
    ? decoded.songs.map((s) => {
        const cat = String((s && s.catLabel) || '').trim();
        const seen = new Set([cat]);
        const badges = [];
        for (const item of (Array.isArray(s && s.badges) ? s.badges : [])) {
          const b = String(item || '').trim();
          if (!b || seen.has(b)) continue;
          seen.add(b);
          badges.push(b);
        }
        return { ...s, catLabel: cat, badges };
      })
    : [];
  return {
    songs,
    courses: Array.isArray(decoded.courses) ? decoded.courses : [],
    refs: Array.isArray(decoded.refs) ? decoded.refs : [],
    tips: Array.isArray(decoded.tips) ? decoded.tips : []
  };
}

function sanitizeEntries(rawEntries) {
  const clean = {};
  if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
    return clean;
  }
  const ids = Object.keys(rawEntries).sort();
  for (const id of ids) {
    const item = rawEntries[id];
    if (!item || typeof item !== 'object') continue;
    const fav = Boolean(item.fav);
    const sung = Boolean(item.sung);
    const keyNum = Number(item.key);
    const key = Number.isFinite(keyNum)
      ? Math.max(KEY_MIN, Math.min(KEY_MAX, Math.round(keyNum)))
      : 0;
    const memo = typeof item.memo === 'string'
      ? item.memo.trim().slice(0, MAX_MEMO_LEN)
      : '';
    if (fav || sung || key !== 0 || memo.length > 0) {
      clean[id] = { fav, sung, key, memo };
    }
  }
  return clean;
}

function sanitizeState(rawState) {
  const entries = sanitizeEntries(rawState && rawState.entries);
  const viewMode = rawState && rawState.viewMode === 'list' ? 'list' : 'card';
  const theme = rawState && rawState.theme === 'night' ? 'night' : 'paper';
  return { entries, viewMode, theme };
}

function stableStateSignature(state) {
  return JSON.stringify(sanitizeState(state));
}

function hasAnyMeaningfulState(state) {
  const s = sanitizeState(state);
  return Object.keys(s.entries).length > 0 || s.viewMode !== 'card' || s.theme !== 'paper';
}

function waitForVocalApp() {
  if (window.VOCAL_APP) return Promise.resolve(window.VOCAL_APP);
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (window.VOCAL_APP || Date.now() - started > 5000) {
        clearInterval(timer);
        resolve(window.VOCAL_APP || null);
      }
    }, 20);
  });
}

async function init() {
  const appHooks = await waitForVocalApp();
  if (!appHooks) {
    console.warn('[VocalMaster] VOCAL_APP hooks not found; skipping Firestore init.');
    return;
  }

  let firebaseConfig;
  try {
    const res = await fetch('./firebase-applet-config.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status} while loading firebase-applet-config.json`);
    firebaseConfig = await res.json();
  } catch (err) {
    console.warn('[VocalMaster] Failed to load Firebase config; using local fallback.', err);
    return;
  }

  const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  const db = getFirestore(app, databaseId);

  console.info(
    `[VocalMaster] Firestore initialized (project=${firebaseConfig.projectId}, db=${databaseId})`
  );

  // Startup connection validation
  async function testConnection() {
    try {
      await getDocFromServer(doc(db, 'test', 'connection'));
      console.info('[VocalMaster] Firestore connection check OK.');
    } catch (error) {
      if (error instanceof Error && error.message.includes('the client is offline')) {
        console.error('[VocalMaster] Please check your Firebase configuration (client is offline).');
      } else {
        console.warn('[VocalMaster] Firestore connection check warning:', error);
      }
    }
  }
  testConnection();

  const catalogRef = doc(db, CATALOG_COLLECTION, CATALOG_DOC_ID);
  const stateRef = doc(db, STATE_COLLECTION, STATE_DOC_ID);

  let ready = false;
  let migrationChecked = false;
  let lastSyncedSignature = '';
  let lastCatalogSignature = '';
  let debounceTimer = null;
  let saveQueue = Promise.resolve();

  function enqueueStateWrite(nextState, reason = 'update') {
    const clean = sanitizeState(nextState);
    const sig = stableStateSignature(clean);
    if (reason !== 'migration' && sig === lastSyncedSignature) {
      return saveQueue;
    }

    lastSyncedSignature = sig;
    saveQueue = saveQueue
      .then(async () => {
        try {
          await setDoc(stateRef, {
            entries: clean.entries,
            viewMode: clean.viewMode,
            theme: clean.theme,
            updatedAt: serverTimestamp()
          });
          console.info(
            `[VocalMaster] State saved to Firestore (${reason}): ` +
            `entries=${Object.keys(clean.entries).length}, view=${clean.viewMode}, theme=${clean.theme}`
          );
        } catch (error) {
          // Reset signature so the next user action can retry saving
          if (lastSyncedSignature === sig) lastSyncedSignature = '';
          handleFirestoreError(error, OperationType.WRITE, STATE_PATH, false);
        }
      });
    return saveQueue;
  }

  function scheduleStateWrite(nextState, delayMs = 200) {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      enqueueStateWrite(nextState, 'debounced-update');
    }, delayMs);
  }

  let catalogSaveQueue = Promise.resolve();

  function enqueueCatalogWrite(nextCatalog, reason = 'catalog-update') {
    const clean = normalizeCatalog(nextCatalog);
    const payload = {
      songs: clean.songs,
      courses: clean.courses,
      refs: clean.refs,
      tips: clean.tips,
      cardCount: clean.songs.length,
      songCount: calcSongCount(clean.songs),
      source: 'data/vocal-data.js',
      updatedAt: serverTimestamp()
    };

    catalogSaveQueue = catalogSaveQueue.then(async () => {
      try {
        await setDoc(catalogRef, payload);
        if (typeof appHooks.updateCatalogDate === 'function') {
          appHooks.updateCatalogDate(new Date().toISOString());
        }
        console.info(
          `[VocalMaster] Catalog saved to Firestore (${reason}): ` +
          `${payload.songCount}곡 (${payload.cardCount}장 카드)`
        );
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, CATALOG_PATH, false);
      }
    });
    return catalogSaveQueue;
  }

  function catalogSignature(catalog) {
    const songs = Array.isArray(catalog && catalog.songs) ? catalog.songs : [];
    return songs.map((s) => `${s.id}:${s.title || ''}:${s.tj || ''}:${s.ky || ''}`).join('|');
  }

  function enqueueCatalogDelete(songId, reason = 'song-delete') {
    catalogSaveQueue = catalogSaveQueue.then(async () => {
      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(catalogRef);
          if (!snap.exists()) return;
          const remote = snap.data() || {};
          const remoteSongs = Array.isArray(remote.songs) ? remote.songs : [];
          const nextSongs = remoteSongs.filter((s) => s && s.id !== songId);
          if (nextSongs.length === remoteSongs.length) return;
          tx.set(catalogRef, {
            ...remote,
            songs: nextSongs,
            cardCount: nextSongs.length,
            songCount: calcSongCount(nextSongs),
            updatedAt: serverTimestamp()
          });
        });
        if (typeof appHooks.updateCatalogDate === 'function') {
          appHooks.updateCatalogDate(new Date().toISOString());
        }
        console.info(`[VocalMaster] Song deleted via transaction (${reason}): id=${songId}`);
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, CATALOG_PATH, false);
      }
    });
    return catalogSaveQueue;
  }

  function enqueueCatalogRestore(songObj, index, reason = 'song-restore') {
    catalogSaveQueue = catalogSaveQueue.then(async () => {
      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(catalogRef);
          if (!snap.exists()) return;
          const remote = snap.data() || {};
          const remoteSongs = Array.isArray(remote.songs) ? remote.songs : [];
          if (remoteSongs.some((s) => s && s.id === songObj.id)) return;
          const insertAt = Math.max(0, Math.min(Number(index) || 0, remoteSongs.length));
          const nextSongs = [...remoteSongs.slice(0, insertAt), songObj, ...remoteSongs.slice(insertAt)];
          tx.set(catalogRef, {
            ...remote,
            songs: nextSongs,
            cardCount: nextSongs.length,
            songCount: calcSongCount(nextSongs),
            updatedAt: serverTimestamp()
          });
        });
        if (typeof appHooks.updateCatalogDate === 'function') {
          appHooks.updateCatalogDate(new Date().toISOString());
        }
        console.info(`[VocalMaster] Song restored via transaction (${reason}): id=${songObj.id}`);
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, CATALOG_PATH, false);
      }
    });
    return catalogSaveQueue;
  }

  // Expose sync API for index.html interactions
  window.VOCAL_SYNC = {
    isReady: () => ready,
    getConfigSummary: () => ({
      projectId: firebaseConfig.projectId,
      databaseId,
      catalogPath: CATALOG_PATH,
      statePath: STATE_PATH
    }),
    saveCatalog: (nextCatalog, reason = 'catalog-update') => enqueueCatalogWrite(nextCatalog, reason),
    deleteSong: (songId, reason = 'song-delete') => enqueueCatalogDelete(songId, reason),
    restoreSong: (songObj, index, reason = 'song-restore') => enqueueCatalogRestore(songObj, index, reason),
    saveState: (nextState, reason = 'update') => {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      return enqueueStateWrite(nextState, reason);
    },
    saveStateDebounced: (nextState, delayMs = 200) => {
      scheduleStateWrite(nextState, delayMs);
    }
  };

  // 1. Load catalog from Firestore (auto-seed if missing/empty; keep local fallback on failure)
  async function loadOrSeedCatalog() {
    const fallback = appHooks.getFallbackCatalog();
    const fallbackSongs = Array.isArray(fallback && fallback.songs) ? fallback.songs : [];

    try {
      const snap = await getDoc(catalogRef);
      if (snap.exists()) {
        const remote = snap.data();
        const remoteSongs = Array.isArray(remote && remote.songs) ? remote.songs : [];
        if (remoteSongs.length > 0) {
          const catalog = normalizeCatalog({
            songs: remoteSongs,
            courses: Array.isArray(remote.courses) ? remote.courses : (fallback.courses || []),
            refs: Array.isArray(remote.refs) ? remote.refs : (fallback.refs || []),
            tips: Array.isArray(remote.tips) ? remote.tips : (fallback.tips || [])
          });
          const updatedAtIso = remote && remote.updatedAt && typeof remote.updatedAt.toDate === 'function'
            ? remote.updatedAt.toDate().toISOString()
            : null;
          appHooks.applyCatalog(catalog, 'firestore', { updatedAt: updatedAtIso });
          console.info(
            `[VocalMaster] Catalog loaded from Firestore: ` +
            `${calcSongCount(catalog.songs)}곡 (${catalog.songs.length}장 카드), ` +
            `courses=${catalog.courses.length}, refs=${catalog.refs.length}, tips=${catalog.tips.length}`
          );
          return;
        }
      }

      // Empty or missing doc: auto-seed from data/vocal-data.js
      if (fallbackSongs.length > 0) {
        const cleanFallback = normalizeCatalog(fallback);
        const payload = {
          songs: cleanFallback.songs,
          courses: cleanFallback.courses,
          refs: cleanFallback.refs,
          tips: cleanFallback.tips,
          cardCount: cleanFallback.songs.length,
          songCount: calcSongCount(cleanFallback.songs),
          source: 'data/vocal-data.js',
          updatedAt: serverTimestamp()
        };
        try {
          await setDoc(catalogRef, payload);
          console.info(
            `[VocalMaster] Catalog seeded to Firestore (${CATALOG_PATH}): ` +
            `${payload.songCount}곡 (${payload.cardCount}장 카드)`
          );
        } catch (seedErr) {
          handleFirestoreError(seedErr, OperationType.WRITE, CATALOG_PATH, false);
        }
      } else {
        console.warn('[VocalMaster] Fallback catalog is empty; cannot seed.');
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, CATALOG_PATH, false);
      console.warn(
        `[VocalMaster] Using local data/vocal-data.js fallback: ` +
        `${calcSongCount(fallbackSongs)}곡 (${fallbackSongs.length}장 카드)`
      );
    }
  }

  // 2. Real-time personal state sync with one-time localStorage migration
  const unsubscribeState = onSnapshot(
    stateRef,
    (snap) => {
      // Skip local echoed writes or while a debounced local edit is pending
      if (snap.metadata && snap.metadata.hasPendingWrites) {
        return;
      }
      if (debounceTimer !== null) {
        return;
      }

      const localSnapshot = appHooks.getSnapshotState();

      if (!snap.exists()) {
        if (!migrationChecked && !(snap.metadata && snap.metadata.fromCache)) {
          migrationChecked = true;
          if (hasAnyMeaningfulState(localSnapshot)) {
            console.info(
              `[VocalMaster] Firestore state empty; migrating localStorage state ` +
              `(${Object.keys(localSnapshot.entries || {}).length} entries, ` +
              `view=${localSnapshot.viewMode}, theme=${localSnapshot.theme}).`
            );
            enqueueStateWrite(localSnapshot, 'migration');
          } else {
            lastSyncedSignature = stableStateSignature(localSnapshot);
            console.info('[VocalMaster] Firestore state empty and no local data to migrate.');
          }
        } else if (!migrationChecked) {
          // Wait for server response before deciding to migrate
          return;
        }
        ready = true;
        return;
      }

      migrationChecked = true;
      ready = true;

      const remoteState = sanitizeState(snap.data());
      const remoteSig = stableStateSignature(remoteState);
      if (remoteSig === lastSyncedSignature) {
        return;
      }
      lastSyncedSignature = remoteSig;

      appHooks.applyRemoteState(remoteState);
      console.info(
        `[VocalMaster] State synced from Firestore (${snap.metadata && snap.metadata.fromCache ? 'cache' : 'server'}): ` +
        `entries=${Object.keys(remoteState.entries).length}, view=${remoteState.viewMode}, theme=${remoteState.theme}`
      );
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, STATE_PATH, false);
      console.warn('[VocalMaster] Continuing with localStorage fallback for personal state.');
    }
  );

  // 3. Real-time catalog sync so additions/deletions on another tab/device never cause lost updates
  const unsubscribeCatalog = onSnapshot(
    catalogRef,
    (snap) => {
      if (snap.metadata && snap.metadata.hasPendingWrites) return;
      if (!snap.exists()) return;
      const remote = snap.data();
      const remoteSongs = Array.isArray(remote && remote.songs) ? remote.songs : [];
      if (remoteSongs.length === 0) return;
      const fallback = appHooks.getFallbackCatalog();
      const catalog = normalizeCatalog({
        songs: remoteSongs,
        courses: Array.isArray(remote.courses) ? remote.courses : (fallback.courses || []),
        refs: Array.isArray(remote.refs) ? remote.refs : (fallback.refs || []),
        tips: Array.isArray(remote.tips) ? remote.tips : (fallback.tips || [])
      });
      const sig = catalogSignature(catalog);
      if (sig === lastCatalogSignature) return;
      lastCatalogSignature = sig;
      const updatedAtIso = remote && remote.updatedAt && typeof remote.updatedAt.toDate === 'function'
        ? remote.updatedAt.toDate().toISOString()
        : null;
      appHooks.applyCatalog(catalog, 'firestore', { updatedAt: updatedAtIso });
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, CATALOG_PATH, false);
    }
  );

  // Clean up listener on page unload
  window.addEventListener('beforeunload', () => {
    unsubscribeState();
    unsubscribeCatalog();
  });

  await loadOrSeedCatalog();
  ready = true;
}

init().catch((err) => {
  console.error('[VocalMaster] Unexpected Firebase sync init error:', err);
});
