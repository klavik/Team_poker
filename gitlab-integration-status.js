import {
  getApps,
  getApp
} from "https://www.gstatic.com/firebasejs/12.15.0/firebase-app.js";

import {
  getAuth,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/12.15.0/firebase-auth.js";

import {
  getFirestore,
  doc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/12.15.0/firebase-firestore.js";

import { createFirestoreOps } from "./firestore-guard.js?v=1.3.20n";
const { getDocFromServer, onSnapshot, setDoc, updateDoc } = createFirestoreOps("gitlab");

const config =
  window.GITLAB_CONNECTOR_INTEGRATION || {};

const RETRY_DELAY_MS = 30000;

let currentUser = null;
let db = null;
const QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
const ERROR_COOLDOWN_MS = 60 * 1000;
const lastRetryByKey = new Map();
let active = null;
let quotaUntil = 0;
let scheduled = false;
let pageSuspended = false;

function addStyles() {
  if (document.getElementById("gitlabConnectorStatusStyle")) {
    return;
  }

  const style = document.createElement("style");
  style.id = "gitlabConnectorStatusStyle";
  style.textContent = `
    .gitlab-connector-box{
      margin-top:12px;
      padding:10px 12px;
      border:1px solid #d9dde7;
      border-radius:10px;
      background:#f8f9fc;
      font-size:13px;
      line-height:1.45;
    }
    .gitlab-connector-box.ok{
      color:#137333;
      border-color:#bfe6ca;
      background:#eef9f1;
    }
    .gitlab-connector-box.warn{
      color:#8a5a12;
      border-color:#e9cf9a;
      background:#fff8e9;
    }
    .gitlab-connector-box.error{
      color:#b3261e;
      border-color:#f5b7b1;
      background:#fff3f2;
    }
    .gitlab-connector-box .gitlab-retry{
      margin-top:8px;
      border:0;
      border-radius:8px;
      padding:7px 10px;
      background:#edf1f7;
      color:#172033;
      font-weight:700;
      cursor:pointer;
    }
    .gitlab-connector-box .gitlab-retry:disabled{
      cursor:default;
      opacity:.55;
    }
  `;

  document.head.appendChild(style);
}

function ensureBox() {
  addStyles();

  let box = document.getElementById("gitlabConnectorStatusBox");
  if (box) return box;

  const calculatorBox =
    document.getElementById("teamCalculatorSyncBox");
  const finalMessage =
    document.getElementById("finalMessage");
  const anchor = calculatorBox || finalMessage;

  if (!anchor) return null;

  box = document.createElement("div");
  box.id = "gitlabConnectorStatusBox";
  box.className = "gitlab-connector-box";
  box.textContent =
    "После фиксации оценка будет поставлена в очередь GitLab.";

  anchor.insertAdjacentElement("afterend", box);
  return box;
}

function setStatus(
  text,
  type = "",
  retryHandler = null,
  retryDisabled = false,
  refreshHandler = null
) {
  const box = ensureBox();
  if (!box) return;

  box.className =
    "gitlab-connector-box"
    + (type ? ` ${type}` : "");

  box.textContent = text;

  if (retryHandler || retryDisabled) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "gitlab-retry";
    button.textContent = "Передать повторно";
    button.disabled = retryDisabled;

    if (retryHandler && !retryDisabled) {
      button.addEventListener("click", retryHandler);
    }

    box.appendChild(document.createElement("br"));
    box.appendChild(button);
  }
  if (refreshHandler) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "gitlab-retry";
    button.style.marginLeft = "8px";
    button.textContent = "Проверить статус";
    button.addEventListener("click", refreshHandler);
    box.appendChild(button);
  }
}

function configured() {
  // GitLab вызывается через mac_connector; его адрес задан локально.
  return Boolean(
    window.GITLAB_CONNECTOR_INTEGRATION
    && config.enabled !== false
  );
}

// Для формата Firestore-заданий сохраняем хост из ссылки на задачу.
// Ровно такой же способ используется в app.js Team_poker v1.3.16.
function gitLabBaseUrlFromTaskUrl(externalTaskUrl) {
  try {
    const url = new URL(String(externalTaskUrl || "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "";
    }
    return url.origin;
  } catch {
    return "";
  }
}

function canManualRetry() {
  const api = window.TeamPokerIntegration;

  return Boolean(
    api
    && typeof api.canManageCurrentEstimation === "function"
    && api.canManageCurrentEstimation()
  );
}

function currentDescriptor() {
  const api = window.TeamPokerIntegration;

  if (
    !api
    || typeof api.getCurrentGitLabJobDescriptor !== "function"
  ) {
    return null;
  }

  return api.getCurrentGitLabJobDescriptor();
}

function jobReference(descriptor) {
  return doc(
    db,
    "teams", descriptor.teamId,
    descriptor.collectionName || "gitlab_jobs",
    descriptor.id
  );
}

function humanDate(value) {
  if (!value) return "";

  const date = typeof value.toDate === "function"
    ? value.toDate()
    : null;

  return date
    ? date.toLocaleString("ru-RU")
    : "";
}

function descriptorKey(descriptor) {
  return JSON.stringify([currentUser?.uid, descriptor.teamId,
    descriptor.collectionName || "gitlab_jobs", descriptor.id]);
}

function isCurrent(entry) {
  const descriptor = currentDescriptor();
  return active === entry && Boolean(currentUser && descriptor)
    && descriptorKey(descriptor) === entry.key;
}

function stopWatch(entry) {
  if (!entry) return;
  entry.generation += 1;
  const unsubscribe = entry.unsubscribe;
  entry.unsubscribe = null;
  if (unsubscribe) unsubscribe();
}

function clearActive() {
  stopWatch(active);
  active = null;
}

function isQuotaError(error) {
  return String(error?.code || "").includes("resource-exhausted")
    || /quota exceeded|\b429\b/i.test(String(error?.message || ""));
}

function recordError(entry, error) {
  const quota = isQuotaError(error);
  const blockedUntil = error?.teamPokerQuotaPaused && Number.isFinite(error.retryAt)
    ? error.retryAt : Date.now() + (quota ? QUOTA_COOLDOWN_MS : ERROR_COOLDOWN_MS);
  if (quota) quotaUntil = Math.max(quotaUntil, blockedUntil);
  entry.blockedUntil = blockedUntil;
  entry.error = quota
    ? "Лимит чтения Firestore исчерпан. Проверка приостановлена; повторите позже."
    : `Не удалось получить статус задания GitLab: ${error?.message || error}.`;
}

function paint(entry) {
  if (!isCurrent(entry)) return;
  const descriptor = entry.descriptor;
  const retry = canManualRetry() ? () => retryJob(entry) : null;
  const refresh = () => refreshStatus(entry);
  if (entry.retrying) {
    setStatus("Повторная передача в GitLab запрашивается…", "warn", null, Boolean(retry));
    return;
  }
  if (entry.error || Date.now() < quotaUntil) {
    const suffix = entry.job?.status === "succeeded" ? " Последний известный статус: передано." : "";
    setStatus((entry.error || "Лимит Firestore: проверка временно приостановлена.") + suffix,
      "error", null, false, refresh);
    return;
  }
  if (!entry.seen) {
    setStatus("Проверяется статус задания GitLab…", "warn", null, false, refresh);
    return;
  }
  if (!entry.job) {
    setStatus("Для этой зафиксированной оценки ещё нет задания GitLab.", "warn", retry, false, refresh);
    return;
  }
  const job = entry.job;
  if (job.status === "pending" || job.status === "processing") {
    setStatus(job.status === "processing" ? "Mac-коннектор передаёт оценку в GitLab…"
      : "Ожидает Mac-коннектор. Включите MacBook и подключите корпоративный VPN.",
      "warn", null, Boolean(retry));
    return;
  }
  if (job.status === "succeeded") {
    const completedAt = humanDate(job.completedAt);
    const estimate = job.gitlabResult?.humanTimeEstimate || `${descriptor.finalEstimate} д.`;
    setStatus(`Передано в GitLab: ${estimate}; метка ${job.gitlabLabel || "estimate::done"} установлена`
      + (completedAt ? ` · ${completedAt}` : ""), "ok", retry, false, refresh);
    return;
  }
  if (job.status === "failed") {
    setStatus(`Ошибка передачи в GitLab: ${job.lastError || "неизвестная ошибка"}`,
      "error", retry, false, refresh);
    return;
  }
  setStatus(`Неизвестный статус задания GitLab: ${job.status || "—"}.`, "warn", null, false, refresh);
}

function watch(entry) {
  if (!isCurrent(entry) || entry.unsubscribe || entry.retrying || entry.terminal
      || pageSuspended || document.hidden) return;
  if (Date.now() < Math.max(quotaUntil, entry.blockedUntil)) {
    paint(entry);
    return;
  }
  entry.error = null;
  const generation = ++entry.generation;
  const valid = () => isCurrent(entry) && entry.generation === generation;
  try {
    entry.unsubscribe = onSnapshot(jobReference(entry.descriptor), { includeMetadataChanges: true }, snapshot => {
      if (!valid()) return;
      // Cache or local writes may show an old terminal status just before a retry.
      // Only a confirmed server snapshot may terminate observation.
      if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
      entry.seen = true;
      entry.job = snapshot.exists() ? snapshot.data() : null;
      entry.error = null;
      entry.terminal = ["succeeded", "failed"].includes(entry.job?.status);
      if (entry.terminal) stopWatch(entry);
      paint(entry);
    }, error => {
      if (!valid()) return;
      stopWatch(entry);
      recordError(entry, error);
      console.error("GitLab status listener stopped", error);
      paint(entry);
    });
  } catch (error) {
    stopWatch(entry);
    recordError(entry, error);
  }
  paint(entry);
}

function refreshStatus(entry) {
  if (!isCurrent(entry) || entry.retrying || document.hidden || pageSuspended) return;
  if (entry.unsubscribe && !entry.seen) return;
  if (Date.now() < Math.max(quotaUntil, entry.blockedUntil)) {
    paint(entry);
    return;
  }
  stopWatch(entry);
  entry.terminal = false;
  entry.error = null;
  entry.seen = false;
  watch(entry);
}

async function retryJob(entry) {
  if (!isCurrent(entry) || !canManualRetry() || entry.retrying) return;
  if (Date.now() < Math.max(quotaUntil, entry.blockedUntil)) { paint(entry); return; }
  const now = Date.now();
  if (now - (lastRetryByKey.get(entry.key) ?? -Infinity) < RETRY_DELAY_MS) return;
  lastRetryByKey.set(entry.key, now);
  if (lastRetryByKey.size > 200) lastRetryByKey.delete(lastRetryByKey.keys().next().value);
  const descriptor = entry.descriptor;
  const ref = jobReference(descriptor);
  const user = currentUser;
  entry.retrying = true;
  stopWatch(entry);
  paint(entry);
  try {
    const snapshot = await getDocFromServer(ref);
    // Do not write to a stale task or under a different user after navigation.
    if (!isCurrent(entry) || !canManualRetry()) return;
    if (!snapshot.exists()) {
      await setDoc(ref, {
        schemaVersion: 1,
        type: "sync_gitlab_estimate",
        status: "pending",
        idempotencyKey: descriptor.id,

        teamId: descriptor.teamId,
        sessionId: descriptor.sessionId,
        issueId: descriptor.issueId,
        issueTitle: "",
        externalTaskUrl: descriptor.externalTaskUrl,

        estimatedRole: descriptor.estimatedRole,
        finalEstimate: Number(descriptor.finalEstimate),
        estimateVersion: Number(descriptor.estimateVersion),
        gitlabLabel: String(
          config.label || "estimate::done"
        ).trim() || "estimate::done",
        gitlabBaseUrl: gitLabBaseUrlFromTaskUrl(
          descriptor.externalTaskUrl
        ),

        requestedByUid: user.uid,
        requestedByEmail: user.email || "",
        requestedByDisplayName:
          user.displayName
          || user.email
          || "",
        requestedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        attempts: 0
      });
    } else {
      const job = snapshot.data() || {};

      if (["pending", "processing"].includes(job.status)) {
        entry.job = job;
        entry.seen = true;
        entry.terminal = false;
        return;
      }

      if (!["failed", "succeeded"].includes(job.status)) {
        throw new Error(
          `Нельзя повторить job со статусом ${job.status || "—"}`
        );
      }

      await updateDoc(ref, {
        status: "pending",
        lastError: null,
        nextAttemptAt: null,
        retryRequestedByUid: user.uid,
        retryRequestedByEmail: user.email || "",
        retryRequestedByDisplayName:
          user.displayName
          || user.email
          || "",
        retryRequestedAt: serverTimestamp(),
        requestedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }

    entry.job = { status: "pending" };
    entry.seen = true;
    entry.terminal = false;
    entry.error = null;
  } catch (error) {
    console.error(error);
    recordError(entry, error);
    entry.terminal = false;
  } finally {
    entry.retrying = false;
    if (isCurrent(entry)) {
      paint(entry);
      watch(entry);
    }
  }
}

function render() {
  const descriptor = currentDescriptor();
  if (!configured() || !currentUser || !db || !descriptor) {
    clearActive();
    setStatus(!configured()
      ? "GitLab-интеграция отключена или не настроена: проверьте gitlab-integration-config.js."
      : !currentUser || !db ? "Войдите в Team_poker, чтобы видеть статус GitLab."
      : "После фиксации оценки задача будет автоматически поставлена в очередь GitLab.",
      !configured() ? "error" : "");
    return;
  }
  const key = descriptorKey(descriptor);
  if (active?.key !== key) {
    clearActive();
    active = { key, descriptor, generation: 0, unsubscribe: null,
      seen: false, job: null, terminal: false, retrying: false,
      error: null, blockedUntil: 0 };
  } else {
    active.descriptor = descriptor;
  }
  paint(active);
  // Repeated UI renders cannot restart a failed listener: only explicit
  // refresh, a visibility/network event, or changing the task can do so.
  if (!active.error) watch(active);
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => { scheduled = false; render(); });
}

function resume() {
  if (document.hidden || pageSuspended) return;
  if (active && isCurrent(active)) {
    if (!active.terminal && !active.unsubscribe) refreshStatus(active);
    else paint(active);
  } else schedule();
}

async function start() {
  // app.js may initialize Firebase asynchronously before the first auth event.
  for (let attempt = 0; !getApps().length && attempt < 100; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!getApps().length) {
    setStatus("Firebase ещё не инициализирован. Обновите страницу.", "error");
    return;
  }
  const app = getApp();
  const databaseId = window.PLANNING_POKER_CONFIG?.firestoreDatabaseId;
  db = databaseId && databaseId !== "(default)" ? getFirestore(app, databaseId) : getFirestore(app);
  onAuthStateChanged(getAuth(app), user => {
    if (currentUser?.uid !== user?.uid) clearActive();
    currentUser = user;
    schedule();
  });
  for (const event of ["hashchange", "team-poker:task-changed", "team-poker:issues-changed"]) {
    window.addEventListener(event, schedule);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopWatch(active);
    else resume();
  });
  window.addEventListener("team-poker:firestore-quota-resumed", resume);
  window.addEventListener("online", () => {
    if (active?.error || (active && !active.unsubscribe && !active.terminal)) resume();
  });
  window.addEventListener("pagehide", () => { pageSuspended = true; stopWatch(active); });
  window.addEventListener("pageshow", event => {
    pageSuspended = false;
    if (event.persisted) resume();
  });
  schedule();
}

start().catch(error => {
  console.error(error);
  setStatus("Не удалось запустить интеграцию GitLab.", "error");
});
