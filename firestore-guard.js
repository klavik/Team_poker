/*
 * Team_poker 1.3.20n / fs2 — shared quota gate and local read diagnostics.
 * All counters are logical application events, not Firestore billed reads.
 * No document contents, IDs, emails or credentials are recorded or transmitted.
 */
import {
  query as sdkQuery, onSnapshot as sdkOnSnapshot,
  getDoc as sdkGetDoc, getDocs as sdkGetDocs,
  getDocFromServer as sdkGetDocFromServer, getDocsFromServer as sdkGetDocsFromServer,
  addDoc as sdkAddDoc, setDoc as sdkSetDoc, updateDoc as sdkUpdateDoc,
  deleteDoc as sdkDeleteDoc, writeBatch as sdkWriteBatch,
  runTransaction as sdkRunTransaction, disableNetwork, enableNetwork
} from "https://www.gstatic.com/firebasejs/12.15.0/firebase-firestore.js";

const BUILD = "1.3.20n-20261223-fs2-r2";
const BASE_DELAY = 15 * 60 * 1000;
const MAX_DELAY = 60 * 60 * 1000;
const STRIKE_RESET = 2 * 60 * 60 * 1000;
const startedAt = Date.now();
const counters = new Map();
const queryPaths = new WeakMap();
const subscriptions = new Set();
let firestore = null;
let storageKey = null;
let pause = { until: 0, strikes: 0, at: 0 };
let timer = null;
let networkRetryTimer = null;
let networkChain = Promise.resolve();
let networkHeld = false;
let restoring = false;

function increment(key, event, amount = 1) {
  if (!counters.has(key)) counters.set(key, {});
  const row = counters.get(key);
  row[event] = (row[event] || 0) + amount;
}

function safePath(ref) {
  if (!ref || typeof ref !== "object") return "(unknown)";
  if (queryPaths.has(ref)) return queryPaths.get(ref);
  // A Firestore path alternates collection names and document IDs.
  // Never include document IDs; collection names are static in this app.
  if (typeof ref.path === "string") {
    return ref.path.split("/").map((part, i) => i % 2 ? "*" : part).join("/");
  }
  return "(query)";
}

function readPause() {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) || "null");
    if (raw && Number.isFinite(raw.until) && Number.isFinite(raw.at)
        && Number.isFinite(raw.strikes) && raw.strikes >= 0
        && raw.until <= Date.now() + MAX_DELAY + 60000) return raw;
  } catch { /* Private browsing may prohibit storage. */ }
  return null;
}

function isQuota(error) {
  return String(error?.code || "").includes("resource-exhausted")
    || /quota exceeded|\b429\b/i.test(String(error?.message || ""));
}

export function quotaPaused() {
  return Date.now() < pause.until || restoring || networkHeld;
}

function pauseError() {
  const error = new Error("Лимит Firestore: синхронизация временно приостановлена. Повторите после восстановления.");
  error.code = "resource-exhausted";
  error.teamPokerQuotaPaused = true;
  error.retryAt = Math.max(Date.now(), pause.until);
  return error;
}

function updateBanner() {
  const banner = document.getElementById("firestoreQuotaBanner");
  if (!banner) return;
  const active = quotaPaused();
  banner.className = "connection-banner" + (active ? "" : " hidden");
  banner.textContent = !active ? "" : Date.now() < pause.until
    ? "Лимит Firestore: синхронизация приостановлена до " +
      new Date(pause.until).toLocaleTimeString("ru-RU", { hour:"2-digit", minute:"2-digit" }) +
      ". Данные могут быть устаревшими. Новые записи временно заблокированы; уже начатые операции могут ожидать подтверждения."
    : "Восстанавливаем синхронизацию Firestore. Дождитесь подключения.";
}

function detach(entry) {
  entry.generation++;
  if (!entry.unsubscribe) return;
  const unsubscribe = entry.unsubscribe;
  entry.unsubscribe = null;
  try { unsubscribe(); } catch (error) { console.warn("Firestore unsubscribe", error); }
  increment(entry.key, "listenerStops");
}

function snapshotMetrics(key, snapshot) {
  const cache = snapshot?.metadata?.fromCache === true;
  increment(key, cache ? "cacheSnapshots" : "serverSnapshots");
  const count = Array.isArray(snapshot?.docs) ? snapshot.docs.length
    : typeof snapshot?.exists === "function" && snapshot.exists() ? 1 : 0;
  increment(key, cache ? "cacheDocsObserved" : "serverDocsObserved", count);
  if (!cache && typeof snapshot?.docChanges === "function") {
    increment(key, "serverDocChangesObserved", snapshot.docChanges().length);
  }
}

function attach(entry) {
  if (entry.closed || entry.unsubscribe || quotaPaused()) return;
  const generation = ++entry.generation;
  const valid = () => !entry.closed && entry.generation === generation;
  increment(entry.key, "listenerStarts");
  try {
    entry.unsubscribe = sdkOnSnapshot(entry.ref, ...entry.options, snapshot => {
      if (!valid()) return;
      snapshotMetrics(entry.key, snapshot);
      entry.next(snapshot);
    }, error => {
      if (!valid()) return;
      increment(entry.key, "errors");
      detach(entry);
      if (isQuota(error)) {
        // Keep the logical subscription registered; it will be reattached
        // after the shared pause. A quota error is not an integration failure.
        recordQuota(error);
      } else {
        entry.closed = true;
        subscriptions.delete(entry);
        entry.error?.(error);
      }
    });
  } catch (error) {
    increment(entry.key, "errors");
    if (isQuota(error)) recordQuota(error);
    else {
      entry.closed = true;
      subscriptions.delete(entry);
      // Deliver asynchronously, like Firestore's observer.
      queueMicrotask(() => entry.error?.(error));
    }
  }
}

function planResume() {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    const remote = readPause();
    if (remote && remote.until > pause.until) pause = remote;
    if (Date.now() < pause.until) { planResume(); return; }
    reconcileNetwork();
  }, Math.max(0, pause.until - Date.now()) + 500);
}

function reconcileNetwork() {
  if (!firestore) return;
  // Serialize toggles: a quota error during an asynchronous enable cannot
  // accidentally leave the network active while the gate is paused.
  networkChain = networkChain.catch(() => {}).then(async () => {
    const shouldPause = Date.now() < pause.until;
    if (shouldPause) {
      restoring = false;
      for (const entry of subscriptions) detach(entry);
      updateBanner();
      if (!networkHeld) {
        networkHeld = true;
        try { await disableNetwork(firestore); }
        catch (error) {
          increment("guard", "disableFailures");
          console.warn("Firestore quota: disableNetwork failed", error);
          // Keep the application gate closed even if SDK disabling failed.
        }
      }
      planResume();
      return;
    }
    if (!networkHeld && !restoring) return;
    restoring = true;
    updateBanner();
    try {
      await enableNetwork(firestore);
      networkHeld = false;
      restoring = false;
      if (Date.now() < pause.until) { reconcileNetwork(); return; }
      increment("guard", "resumes");
      updateBanner();
      for (const entry of subscriptions) attach(entry);
      window.dispatchEvent(new CustomEvent("team-poker:firestore-quota-resumed"));
    } catch (error) {
      increment("guard", "enableFailures");
      console.warn("Firestore quota: enableNetwork failed", error);
      if (isQuota(error)) recordQuota(error);
      if (networkRetryTimer !== null) clearTimeout(networkRetryTimer);
      networkRetryTimer = setTimeout(() => {
        networkRetryTimer = null;
        reconcileNetwork();
      }, 60000);
    }
  });
}

function recordQuota(error) {
  if (!isQuota(error) || error?.teamPokerQuotaPaused) return;
  increment("guard", "quotaErrors");
  const remote = readPause();
  if (remote && remote.until > pause.until) pause = remote;
  const now = Date.now();
  if (pause.until <= now) {
    const strikes = now - pause.at < STRIKE_RESET ? pause.strikes + 1 : 1;
    pause = { at: now, strikes, until: now + Math.min(MAX_DELAY, BASE_DELAY * 2 ** Math.min(strikes - 1, 2)) };
    try { localStorage.setItem(storageKey, JSON.stringify(pause)); } catch {}
    increment("guard", "pauses");
  }
  for (const entry of subscriptions) detach(entry);
  updateBanner();
  reconcileNetwork();
}

export function configureFirestoreGuard(db) {
  if (firestore === db) return;
  if (firestore) throw new Error("Team_poker expects one Firestore database");
  firestore = db;
  const config = window.PLANNING_POKER_CONFIG || {};
  storageKey = "teamPoker.firestoreQuota.v2:" + (config.firebaseConfig?.projectId || "default")
    + ":" + (config.firestoreDatabaseId || "(default)");
  const stored = readPause();
  if (stored) pause = stored;
  function adoptLivePause() {
    const remote = readPause();
    // A delayed storage event from a sleeping tab must not detach healthy
    // watchers after the stored pause has already expired.
    if (!remote || remote.until <= pause.until || remote.until <= Date.now()) return false;
    pause = remote;
    for (const entry of subscriptions) detach(entry);
    updateBanner();
    reconcileNetwork();
    return true;
  }
  window.addEventListener("storage", event => {
    if (event.key === storageKey) adoptLivePause();
  });
  function wake() {
    if (!adoptLivePause() && Date.now() >= pause.until && (networkHeld || restoring)) reconcileNetwork();
  }
  window.addEventListener("pageshow", wake);
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });
  updateBanner();
  if (Date.now() < pause.until) reconcileNetwork();
}

async function operation(key, fn, snapshot = false) {
  if (quotaPaused()) {
    increment(key, "blocked");
    throw pauseError();
  }
  increment(key, "calls");
  try {
    const result = await fn();
    if (snapshot) snapshotMetrics(key, result);
    increment(key, "completed");
    return result;
  } catch (error) {
    increment(key, "errors");
    recordQuota(error);
    throw error;
  }
}

export function createFirestoreOps(source) {
  const key = (method, ref) => source + "." + method + ":" + safePath(ref);
  const call = (method, fn, snapshot = false) => (ref, ...args) =>
    operation(key(method, ref), () => fn(ref, ...args), snapshot);
  return {
    query(ref, ...args) {
      const result = sdkQuery(ref, ...args);
      queryPaths.set(result, safePath(ref));
      return result;
    },
    onSnapshot(ref, ...args) {
      const options = typeof args[0] === "function" ? [] : [args.shift()];
      const [next, error] = args;
      const entry = { ref, options, next, error, key: key("listen", ref),
        closed: false, unsubscribe: null, generation: 0 };
      subscriptions.add(entry);
      increment(entry.key, "logicalListeners");
      attach(entry);
      return () => {
        if (entry.closed) return;
        entry.closed = true;
        subscriptions.delete(entry);
        detach(entry);
        increment(entry.key, "logicalListenerCloses");
      };
    },
    getDoc: call("getDoc", sdkGetDoc, true),
    getDocs: call("getDocs", sdkGetDocs, true),
    getDocFromServer: call("getDocFromServer", sdkGetDocFromServer, true),
    getDocsFromServer: call("getDocsFromServer", sdkGetDocsFromServer, true),
    addDoc: call("addDoc", sdkAddDoc),
    setDoc: call("setDoc", sdkSetDoc),
    updateDoc: call("updateDoc", sdkUpdateDoc),
    deleteDoc: call("deleteDoc", sdkDeleteDoc),
    runTransaction: call("transaction", sdkRunTransaction),
    writeBatch(db) {
      const batch = sdkWriteBatch(db);
      const wrapper = {
        set(...args) { batch.set(...args); return wrapper; },
        update(...args) { batch.update(...args); return wrapper; },
        delete(...args) { batch.delete(...args); return wrapper; },
        commit() { return operation(source + ".batchCommit", () => batch.commit()); }
      };
      return wrapper;
    }
  };
}

function diagnosticSnapshot() {
  return {
    build: BUILD, since: new Date(startedAt).toISOString(),
    quota: { paused: quotaPaused(), until: pause.until ? new Date(pause.until).toISOString() : null, strikes: pause.strikes },
    logicalActiveListeners: subscriptions.size,
    sdkActiveListeners: [...subscriptions].filter(entry => entry.unsubscribe).length,
    counters: [...counters].map(([operation, events]) => ({ operation, ...events }))
  };
}

window.TeamPokerFirestoreDiagnostics = Object.freeze({
  snapshot: diagnosticSnapshot,
  print() {
    const value = diagnosticSnapshot();
    console.log("Team_poker Firestore diagnostics (logical, not billed)", value);
    console.table(value.counters);
    return value;
  }
});
