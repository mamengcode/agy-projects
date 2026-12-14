const urlParams = new URLSearchParams(window.location.search);
let sidecarToken =
  (typeof window.__SIDECAR_TOKEN__ === "string" && window.__SIDECAR_TOKEN__) ||
  urlParams.get("token") ||
  "";
const HOST_CONVERSATION_ID =
  (typeof window.__SIDECAR_CONVERSATION_ID__ === "string" && window.__SIDECAR_CONVERSATION_ID__) ||
  urlParams.get("conversationId") ||
  "";

let state = { initialized: false, projects: [] };
let detectedWorkspacePath = "";
let lastSeenVersion = "";
let loadedUiAssetMtimeMs = 0;
let pollInFlight = false;
let initialLoadSettled = false;
let resolvedHostProjectId = "";
let hostProjectIdPromise = null;
let lastCoordinatorAttempt = null;

async function resolveHostProjectIdInUi() {
  if (resolvedHostProjectId) return resolvedHostProjectId;
  if (!HOST_CONVERSATION_ID || !window.sidecar?.agent || typeof window.sidecar.agent.getConversationMetadata !== "function") {
    return "";
  }
  if (hostProjectIdPromise) return hostProjectIdPromise;
  hostProjectIdPromise = (async () => {
    let timer = null;
    try {
      const metaRes = await Promise.race([
        window.sidecar.agent.getConversationMetadata(HOST_CONVERSATION_ID),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), 1500);
        })
      ]);
      const meta =
        metaRes?.response?.conversationMetadata?.metadata ||
        metaRes?.response?.conversation_metadata?.metadata ||
        metaRes?.conversationMetadata?.metadata ||
        null;
      const rawPid = meta?.projectId || meta?.project_id || "";
      const pid = typeof rawPid === "string" ? rawPid.trim() : "";
      const isInternalPid =
        Boolean(pid) &&
        ((state?.config?.projectId && state.config.projectId === pid) ||
          (Array.isArray(state?.projects) && state.projects.some((p) => p && p.projectId === pid)));
      if (pid && !isInternalPid) resolvedHostProjectId = pid;
      return resolvedHostProjectId;
    } catch {
      return "";
    } finally {
      if (timer) clearTimeout(timer);
      hostProjectIdPromise = null;
    }
  })();
  return hostProjectIdPromise;
}

// ---------- Host IDE Theme Sync & Light/Dark/System Override ----------
const THEME_MODE_STORAGE_KEY = "agy_ph_theme_mode";

function parseCssColorToRgb(rawColor) {
  const s = String(rawColor || "").trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      if ([r, g, b].every(Number.isFinite)) return { r, g, b };
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if ([r, g, b].every(Number.isFinite)) return { r, g, b };
    }
    return null;
  }
  const rgbMatch = s.match(/^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)/);
  if (rgbMatch) {
    const parseCh = (tok) => {
      const n = parseFloat(tok);
      if (!Number.isFinite(n)) return NaN;
      return tok.endsWith("%") ? Math.round((Math.max(0, Math.min(100, n)) / 100) * 255) : Math.max(0, Math.min(255, n));
    };
    const r = parseCh(rgbMatch[1]);
    const g = parseCh(rgbMatch[2]);
    const b = parseCh(rgbMatch[3]);
    if ([r, g, b].every(Number.isFinite)) return { r, g, b };
    return null;
  }
  const hslMatch = s.match(/^hsla?\(\s*([0-9.]+)(?:deg)?\s*[,\s]\s*([0-9.]+)%\s*[,\s]\s*([0-9.]+)%/);
  if (hslMatch) {
    const h = ((parseFloat(hslMatch[1]) % 360) + 360) % 360;
    const sat = Math.max(0, Math.min(100, parseFloat(hslMatch[2]))) / 100;
    const lit = Math.max(0, Math.min(100, parseFloat(hslMatch[3]))) / 100;
    const c = (1 - Math.abs(2 * lit - 1)) * sat;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = lit - c / 2;
    let r1 = 0; let g1 = 0; let b1 = 0;
    if (h < 60) { r1 = c; g1 = x; }
    else if (h < 120) { r1 = x; g1 = c; }
    else if (h < 180) { g1 = c; b1 = x; }
    else if (h < 240) { g1 = x; b1 = c; }
    else if (h < 300) { r1 = x; b1 = c; }
    else { r1 = c; b1 = x; }
    return {
      r: Math.round((r1 + m) * 255),
      g: Math.round((g1 + m) * 255),
      b: Math.round((b1 + m) * 255)
    };
  }
  return null;
}

function computeRelativeLuminance({ r, g, b }) {
  const toLinear = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function detectHostThemePolarity(explicitVars) {
  const earlyVars =
    !explicitVars && window.__AGY_EARLY_THEME_VARS__ && typeof window.__AGY_EARLY_THEME_VARS__ === "object"
      ? window.__AGY_EARLY_THEME_VARS__
      : null;
  const rawBg =
    (explicitVars && typeof explicitVars["--background"] === "string" && explicitVars["--background"].trim()) ||
    getComputedStyle(document.documentElement).getPropertyValue("--background").trim() ||
    (earlyVars && typeof earlyVars["--background"] === "string" && earlyVars["--background"].trim()) ||
    "";
  const rgb = parseCssColorToRgb(rawBg);
  if (!rgb) return "";
  return computeRelativeLuminance(rgb) < 0.3 ? "dark" : "light";
}

function getStoredThemeMode() {
  try {
    const val = localStorage.getItem(THEME_MODE_STORAGE_KEY);
    if (val === "light" || val === "dark" || val === "system") return val;
  } catch {}
  return "system";
}

function applyThemeMode(mode, hostCssVars) {
  const normalized = mode === "light" || mode === "dark" ? mode : "system";
  document.documentElement.dataset.themeMode = normalized;
  if (normalized === "light" || normalized === "dark") {
    document.documentElement.dataset.theme = normalized;
    return;
  }
  const hostPolarity = detectHostThemePolarity(hostCssVars);
  if (hostPolarity) {
    document.documentElement.dataset.theme = hostPolarity;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

applyThemeMode(getStoredThemeMode());

window.addEventListener("message", (event) => {
  if (event?.data?.type === "theme-change") {
    const vars = event.data?.payload?.cssVariables;
    if (getStoredThemeMode() === "system") {
      applyThemeMode("system", vars);
    }
  }
});

if (typeof window.matchMedia === "function") {
  try {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", () => {
        if (getStoredThemeMode() === "system") applyThemeMode("system");
      });
    }
  } catch {}
}

// ---------- Canonical Model Catalog & Shared UI Helpers ----------
const MODEL_CATALOG = [
  {
    label: "Built-in Swarm Models",
    options: [
      "claude-opus-5-5-high",
      "claude-opus-5-5-medium",
      "claude-sonnet-5-5-medium",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-high",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium"
    ]
  },
  {
    label: "Legacy Tier Aliases",
    options: ["pro", "flash", "flash_lite"]
  }
];

function populateModelCatalogSelects() {
  const selects = document.querySelectorAll("select[data-model-catalog]");
  for (const sel of selects) {
    if (sel.dataset.modelCatalogPopulated === "1") continue;
    const existingValues = new Set(Array.from(sel.options).map((o) => o.value));
    for (const group of MODEL_CATALOG) {
      const optgroup = document.createElement("optgroup");
      optgroup.label = group.label;
      let added = 0;
      for (const modelId of group.options) {
        if (existingValues.has(modelId)) continue;
        const opt = document.createElement("option");
        opt.value = modelId;
        opt.textContent = modelId;
        optgroup.appendChild(opt);
        existingValues.add(modelId);
        added++;
      }
      if (added > 0) sel.appendChild(optgroup);
    }
    sel.dataset.modelCatalogPopulated = "1";
  }
}

populateModelCatalogSelects();

async function withButtonBusy(btn, fn) {
  if (!btn) return await fn();
  if (btn.getAttribute("aria-busy") === "true" || btn.disabled) return;
  const wasDisabled = btn.disabled;
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  try {
    return await fn();
  } finally {
    btn.removeAttribute("aria-busy");
    if (!wasDisabled && btn.dataset.lockedDisabled !== "1") {
      btn.disabled = false;
    }
  }
}

function setButtonContent(btn, iconGlyph, labelText, iconAfter = false) {
  if (!btn) return;
  btn.replaceChildren();
  if (!iconGlyph) {
    btn.textContent = labelText || "";
    return;
  }
  const iconSpan = document.createElement("span");
  iconSpan.setAttribute("aria-hidden", "true");
  iconSpan.textContent = iconGlyph;
  if (!labelText) {
    btn.appendChild(iconSpan);
    return;
  }
  if (iconAfter) {
    btn.append(document.createTextNode(`${labelText} `), iconSpan);
  } else {
    btn.append(iconSpan, document.createTextNode(` ${labelText}`));
  }
}

const dateTimeFormatter =
  typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function"
    ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
    : null;
const relTimeFormatter =
  typeof Intl !== "undefined" && typeof Intl.RelativeTimeFormat === "function"
    ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })
    : null;

function formatTimestampEl(iso) {
  const raw = String(iso || "").trim();
  const normalizedIso = raw.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, "$1T$2");
  const el = document.createElement("time");
  const ts = Date.parse(normalizedIso);
  if (Number.isFinite(ts)) {
    const dt = new Date(ts);
    el.dateTime = dt.toISOString();
    const absLabel = dateTimeFormatter ? dateTimeFormatter.format(dt) : dt.toLocaleString();
    el.title = absLabel;
    const diffSec = Math.round((ts - Date.now()) / 1000);
    const absSec = Math.abs(diffSec);
    if (relTimeFormatter && absSec < 86400 * 7) {
      if (absSec < 60) el.textContent = relTimeFormatter.format(diffSec, "second");
      else if (absSec < 3600) el.textContent = relTimeFormatter.format(Math.round(diffSec / 60), "minute");
      else if (absSec < 86400) el.textContent = relTimeFormatter.format(Math.round(diffSec / 3600), "hour");
      else el.textContent = relTimeFormatter.format(Math.round(diffSec / 86400), "day");
    } else {
      el.textContent = absLabel;
    }
  } else {
    if (raw) el.dateTime = raw;
    el.textContent = raw;
  }
  return el;
}

function inferProjectNameFromPath(wsPath) {
  if (!wsPath) return "";
  const trimmed = String(wsPath).replace(/\/+$/, "");
  const base = trimmed.split("/").pop() || "";
  return base ? `${base} Project` : "";
}

function applyWorkspaceDefaults(wsPath) {
  if (!wsPath) return;
  for (const [wsId, nameId] of [["np-ws", "np-name"], ["inline-np-ws", "inline-np-name"]]) {
    const wsEl = document.getElementById(wsId);
    if (wsEl && !wsEl.value.trim()) {
      wsEl.value = wsPath;
    }
    const nameEl = document.getElementById(nameId);
    if (nameEl && !nameEl.value.trim()) {
      nameEl.value = inferProjectNameFromPath(wsPath);
    }
  }
}

if (window.sidecar && typeof window.sidecar.onWorkspaceChange === "function") {
  window.sidecar.onWorkspaceChange((uris) => {
    if (Array.isArray(uris) && uris.length > 0) {
      const first = String(uris[0] || "");
      detectedWorkspacePath = first.startsWith("file://") ? decodeURIComponent(first.slice(7)) : first;
      applyWorkspaceDefaults(detectedWorkspacePath);
    }
  });
}

function apiUrl(pathname) {
  return pathname.startsWith("/") ? pathname : `/${pathname}`;
}

function buildAuthHeaders(hasJsonBody) {
  const headers = {};
  if (hasJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  if (sidecarToken) {
    headers["X-Sidecar-Token"] = sidecarToken;
  }
  return headers;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000;
  if (typeof AbortController !== "function") {
    return fetch(url, options);
  }
  const controller = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    try { controller.abort(); } catch {}
  }, ms);
  try {
    return await fetch(url, Object.assign({}, options || {}, { signal: controller.signal }));
  } catch (err) {
    if (didTimeout || err?.name === "AbortError") {
      const sec = Math.max(1, Math.round(ms / 1000));
      const timeoutErr = new Error(`Request timed out after ${sec}s — the daemon may still be finishing.`);
      timeoutErr.name = "TimeoutError";
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function defaultApiTimeoutMs(pathname) {
  const cleanPath = String(pathname || "").split("?")[0];
  if (cleanPath === "/api/library/upload" || cleanPath === "/api/library/reindex") {
    return 120000;
  }
  if (cleanPath === "/api/projects/create" || cleanPath === "/api/coordinator/ensure") {
    return 35000;
  }
  if (
    cleanPath.startsWith("/api/swarm/") ||
    cleanPath === "/api/projects/rollover" ||
    cleanPath === "/api/worktrees/action" ||
    cleanPath === "/api/prs/sync" ||
    cleanPath === "/api/threads/action" ||
    cleanPath === "/api/routines/run-now" ||
    cleanPath === "/api/diagnostics"
  ) {
    return 30000;
  }
  return 15000;
}

let refreshTokenPromise = null;
async function refreshSidecarToken() {
  if (refreshTokenPromise) return refreshTokenPromise;
  refreshTokenPromise = (async () => {
    try {
      const res = await fetchWithTimeout("/ui.html", { headers: buildAuthHeaders(false), cache: "no-store" }, 5000);
      if (!res.ok) return "";
      const html = await res.text();
      const m = html.match(/window\.__SIDECAR_TOKEN__\s*=\s*("[^"]+")/);
      if (!m) return "";
      const nextToken = JSON.parse(m[1]);
      if (nextToken && typeof nextToken === "string") {
        sidecarToken = nextToken;
        window.__SIDECAR_TOKEN__ = nextToken;
      }
      return nextToken || "";
    } catch {
      return "";
    } finally {
      refreshTokenPromise = null;
    }
  })();
  return refreshTokenPromise;
}

async function api(pathname, body, opts) {
  const isPost = body !== undefined;
  const explicitMs = opts && Number(opts.timeoutMs);
  const timeoutMs = Number.isFinite(explicitMs) && explicitMs > 0 ? explicitMs : defaultApiTimeoutMs(pathname);
  const doFetch = () =>
    fetchWithTimeout(
      apiUrl(pathname),
      {
        method: isPost ? "POST" : "GET",
        headers: buildAuthHeaders(isPost),
        body: isPost ? JSON.stringify(body) : undefined,
        cache: "no-store"
      },
      timeoutMs
    );

  let res = await doFetch();
  if (res.status === 401) {
    const refreshed = await refreshSidecarToken();
    if (refreshed) {
      res = await doFetch();
    } else {
      const nowMs = Date.now();
      let lastReloadMs = 0;
      try {
        lastReloadMs = Number(sessionStorage.getItem("__agy_reload_ts") || "0");
      } catch {}
      if (!lastReloadMs && typeof window.name === "string" && window.name.startsWith("__agy_reload_ts:")) {
        lastReloadMs = Number(window.name.slice("__agy_reload_ts:".length)) || 0;
      }
      if (!lastReloadMs || nowMs - lastReloadMs > 10000) {
        try {
          sessionStorage.setItem("__agy_reload_ts", String(nowMs));
        } catch {}
        try {
          window.name = `__agy_reload_ts:${nowMs}`;
        } catch {}
        reloadPageSafely("auth");
      }
    }
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ---------- Accessible Notifications (Inline Dialog Alerts + Stackable Top-Layer Popover Toasts) ----------
const pendingToastQueue = [];
const activeToastItems = [];

function announceA11y(message, isAssertive) {
  const text = String(message || "").trim();
  if (!text) return;
  if (typeof document.ariaNotify === "function") {
    try {
      document.ariaNotify(text, { priority: isAssertive ? "high" : "normal" });
      return;
    } catch {}
  }
  const liveEl = document.getElementById(isAssertive ? "toast-live-assertive" : "toast-live-polite");
  if (liveEl) {
    liveEl.textContent = "";
    queueMicrotask(() => {
      liveEl.textContent = text;
    });
  }
}

function resolveDialogEl(dlgOrId) {
  if (!dlgOrId) return null;
  return typeof dlgOrId === "string" ? document.getElementById(dlgOrId) : dlgOrId;
}

function getOpenModalDialog() {
  const openDialogs = Array.from(document.querySelectorAll("dialog[open]"));
  for (let i = openDialogs.length - 1; i >= 0; i--) {
    const dlg = openDialogs[i];
    try {
      if (dlg.matches(":modal") || dlg.open) return dlg;
    } catch {
      if (dlg.open) return dlg;
    }
  }
  return null;
}

function setDialogAlert(dlgOrId, message, tone = "error") {
  const dlg = resolveDialogEl(dlgOrId);
  if (!dlg) return false;
  const alertEl = dlg.querySelector(".dialog-alert");
  if (!alertEl) return false;
  const normalizedTone = tone === "ok" || tone === "info" ? tone : "error";
  const iconChar = normalizedTone === "error" ? "!" : normalizedTone === "ok" ? "✓" : "i";
  alertEl.dataset.tone = normalizedTone;
  alertEl.setAttribute("role", normalizedTone === "error" ? "alert" : "status");
  const iconSpan = document.createElement("span");
  iconSpan.className = "dialog-alert-icon";
  iconSpan.setAttribute("aria-hidden", "true");
  iconSpan.textContent = iconChar;
  const textSpan = document.createElement("span");
  textSpan.className = "dialog-alert-text";
  textSpan.textContent = String(message || "");
  alertEl.replaceChildren(iconSpan, textSpan);
  alertEl.hidden = false;
  announceA11y(message, normalizedTone === "error");
  try {
    alertEl.scrollIntoView({ block: "nearest" });
  } catch {}
  return true;
}

function clearDialogAlert(dlgOrId) {
  const dlg = resolveDialogEl(dlgOrId);
  if (!dlg) return;
  const alertEl = dlg.querySelector(".dialog-alert");
  if (!alertEl) return;
  alertEl.hidden = true;
  alertEl.removeAttribute("data-tone");
  alertEl.replaceChildren();
}

function layoutToastStack() {
  let slot = 0;
  for (let i = activeToastItems.length - 1; i >= 0; i--) {
    const item = activeToastItems[i];
    if (!item || !item.isConnected) continue;
    if (item.dataset.topLayer === "1") {
      item.dataset.toastSlot = String(Math.min(slot, 3));
      slot++;
    } else {
      delete item.dataset.toastSlot;
    }
  }
}

function dismissToastItem(item) {
  if (!item || item._dismissed) return;
  item._dismissed = true;
  if (item._timer) {
    clearTimeout(item._timer);
    item._timer = null;
  }
  const idx = activeToastItems.indexOf(item);
  if (idx >= 0) activeToastItems.splice(idx, 1);
  if (item.dataset.topLayer === "1" && typeof item.hidePopover === "function") {
    try { item.hidePopover(); } catch {}
  }
  try { item.remove(); } catch {}
  layoutToastStack();
}

function renderToastItem(msg, isError, opts = {}) {
  const region = document.getElementById("toast-region");
  if (!region) return;
  const tone = opts.tone || (isError ? "error" : "ok");
  const iconChar = tone === "error" ? "!" : tone === "info" ? "i" : "✓";
  const durationMs = Number.isFinite(Number(opts.durationMs))
    ? Number(opts.durationMs)
    : tone === "error"
      ? 10000
      : 4500;

  while (activeToastItems.length >= 4) {
    dismissToastItem(activeToastItems[0]);
  }

  const item = document.createElement("div");
  item.className = "toast-item";
  item.dataset.tone = tone;
  item.setAttribute("role", tone === "error" ? "alert" : "status");

  const iconSpan = document.createElement("span");
  iconSpan.className = "toast-icon";
  iconSpan.setAttribute("aria-hidden", "true");
  iconSpan.textContent = iconChar;

  const msgSpan = document.createElement("span");
  msgSpan.className = "toast-msg";
  msgSpan.textContent = String(msg || "");

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "toast-close";
  closeBtn.setAttribute("aria-label", "Dismiss notification");
  setButtonContent(closeBtn, "×", "");
  closeBtn.addEventListener("click", () => dismissToastItem(item));

  item.append(iconSpan, msgSpan, closeBtn);
  region.appendChild(item);

  if (typeof item.showPopover === "function") {
    try {
      item.setAttribute("popover", "manual");
      item.showPopover();
      item.dataset.topLayer = "1";
    } catch {
      item.removeAttribute("popover");
      item.dataset.topLayer = "0";
    }
  } else {
    item.dataset.topLayer = "0";
  }

  activeToastItems.push(item);
  layoutToastStack();
  announceA11y(msg, tone === "error");

  if (durationMs > 0) {
    let remaining = durationMs;
    let startedAt = Date.now();
    let paused = false;

    const startTimer = () => {
      if (item._dismissed || paused) return;
      startedAt = Date.now();
      clearTimeout(item._timer);
      item._timer = setTimeout(() => dismissToastItem(item), Math.max(400, remaining));
    };
    const pauseTimer = () => {
      if (item._dismissed || paused) return;
      paused = true;
      clearTimeout(item._timer);
      item._timer = null;
      remaining = Math.max(800, remaining - (Date.now() - startedAt));
    };
    const resumeTimer = () => {
      if (item._dismissed || !paused) return;
      paused = false;
      startTimer();
    };

    item.addEventListener("mouseenter", pauseTimer);
    item.addEventListener("mouseleave", resumeTimer);
    item.addEventListener("focusin", pauseTimer);
    item.addEventListener("focusout", (ev) => {
      if (!item.contains(ev.relatedTarget)) resumeTimer();
    });
    startTimer();
  }
}

function flushPendingToasts() {
  if (getOpenModalDialog()) return;
  while (pendingToastQueue.length > 0) {
    const next = pendingToastQueue.shift();
    if (next) renderToastItem(next.msg, next.isError, next.opts);
  }
}

function showToast(msg, isError, opts = {}) {
  const text = String(msg || "").trim();
  if (!text) return;
  const tone = opts.tone || (isError ? "error" : "ok");
  const openModal = getOpenModalDialog();
  if (openModal && !opts.forceToast) {
    if (tone === "error" && setDialogAlert(openModal, text, "error")) {
      return;
    }
    if (pendingToastQueue.length >= 5) pendingToastQueue.shift();
    pendingToastQueue.push({ msg: text, isError: Boolean(isError), opts });
    return;
  }
  renderToastItem(text, Boolean(isError), opts);
}

function openDialog(id) {
  const dlg = document.getElementById(id);
  if (!dlg) return;
  clearDialogAlert(dlg);
  dlg.dataset.dirty = "";
  dlg.dataset.confirmClose = "";
  try {
    if (!dlg.open) dlg.showModal();
  } catch {
    dlg.setAttribute("open", "");
  }
  const autoEl = dlg.querySelector("[autofocus]");
  if (autoEl && typeof autoEl.focus === "function" && document.activeElement !== autoEl) {
    try { autoEl.focus({ preventScroll: true }); } catch { try { autoEl.focus(); } catch {} }
  }
}

function closeDialog(id) {
  const dlg = document.getElementById(id);
  if (!dlg) return;
  clearDialogAlert(dlg);
  dlg.dataset.dirty = "";
  dlg.dataset.confirmClose = "";
  try {
    if (dlg.open) dlg.close();
    else dlg.removeAttribute("open");
  } catch {
    dlg.removeAttribute("open");
  }
  queueMicrotask(flushPendingToasts);
}

let pendingConfirmHandler = null;
function openConfirmDialog({ title, message, confirmLabel = "Confirm", isDanger = true, onConfirm }) {
  pendingConfirmHandler = typeof onConfirm === "function" ? onConfirm : null;
  const titleEl = document.getElementById("dlg-cf-title");
  const msgEl = document.getElementById("dlg-cf-msg");
  const okBtn = document.getElementById("btn-confirm-ok");
  if (titleEl) {
    titleEl.textContent = title || "Confirm Action";
    titleEl.classList.toggle("text-danger", Boolean(isDanger));
  }
  if (msgEl) msgEl.textContent = message || "Are you sure you want to continue?";
  if (okBtn) {
    okBtn.textContent = confirmLabel;
    okBtn.className = isDanger ? "danger" : "primary";
  }
  openDialog("dlg-confirm");
}

// Safe untrusted HTML snippet renderer using native Sanitizer API setHTML() with attribute-free DOM tokenizer fallback
function renderSafeSnippet(container, rawSnippet) {
  const input = String(rawSnippet || "");
  if ("setHTML" in Element.prototype && typeof container?.setHTML === "function") {
    try {
      container.setHTML(`<code>${input}</code>`, {
        sanitizer: { elements: ["code", "mark", "strong", "em"], attributes: [] }
      });
      return;
    } catch {}
  }
  const decodeBasicEntities = (s) =>
    s.replace(/&(lt|gt|quot|#39|#x27|amp);/gi, (_, ent) => {
      const k = ent.toLowerCase();
      if (k === "lt") return "<";
      if (k === "gt") return ">";
      if (k === "quot") return '"';
      if (k === "#39" || k === "#x27") return "'";
      return "&";
    });
  const codeEl = document.createElement("code");
  const allowed = new Set(["mark", "strong", "em", "code"]);
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g;
  const stack = [codeEl];
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(input)) !== null) {
    if (match.index > lastIdx) {
      stack[stack.length - 1].appendChild(
        document.createTextNode(decodeBasicEntities(input.slice(lastIdx, match.index)))
      );
    }
    const isClose = match[1] === "/";
    const tag = match[2].toLowerCase();
    if (allowed.has(tag)) {
      if (!isClose) {
        const el = document.createElement(tag);
        stack[stack.length - 1].appendChild(el);
        stack.push(el);
      } else {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
      }
    } else if (!isClose && (tag === "script" || tag === "style")) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = input.slice(tokenRe.lastIndex);
      const closeM = closeRe.exec(rest);
      if (closeM) {
        tokenRe.lastIndex += closeM.index + closeM[0].length;
      } else {
        tokenRe.lastIndex = input.length;
      }
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < input.length) {
    stack[stack.length - 1].appendChild(
      document.createTextNode(decodeBasicEntities(input.slice(lastIdx)))
    );
  }
  container.replaceChildren(codeEl);
}

function formatElapsedSeconds(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s >= 3600) {
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  }
  if (s >= 60) {
    return `${Math.floor(s / 60)}m ${s % 60}s`;
  }
  return `${s}s`;
}

// ---------- Modern Accessible Tabs (focusgroup + hidden="until-found" + beforematch) ----------
const tablist = document.getElementById("main-tablist");
const tabs = Array.from(tablist.querySelectorAll("button"));
const panels = tabs.map((t) => document.querySelector(`[aria-labelledby="${t.id}"]`));
const ALL_TAB_IDS = ["tab-overview", "tab-threads", "tab-library", "tab-memory", "tab-prs", "tab-settings"];
const dirtyTabs = new Set(ALL_TAB_IDS);
const needsFocusgroupFallback = !Object.hasOwn(HTMLElement.prototype, "focusGroup");

function syncTabIndex() {
  if (!needsFocusgroupFallback) return;
  tabs.forEach((t) => {
    t.setAttribute("role", "tab");
    t.tabIndex = t.getAttribute("aria-selected") === "true" ? 0 : -1;
  });
}

function getActiveTabId() {
  const active = tabs.find((t) => t.getAttribute("aria-selected") === "true");
  return active ? active.id : "tab-overview";
}

function flushTabRenderIfDirty(tabId) {
  if (!tabId || !dirtyTabs.has(tabId)) return;
  if (!state.initialized || !state.config) return;
  renderTabById(tabId);
}

const TAB_TITLES = {
  "tab-overview": "Overview",
  "tab-threads": "Threads",
  "tab-library": "Library",
  "tab-memory": "Memory",
  "tab-prs": "Pull Requests",
  "tab-settings": "Settings"
};

function updateDocumentTitle() {
  const tabLabel = TAB_TITLES[getActiveTabId()] || "Overview";
  const projName = state.initialized && state.config?.name ? String(state.config.name).trim() : "";
  document.title = projName
    ? `${tabLabel} · ${projName} — Project Hub`
    : `${tabLabel} — Project Hub`;
}

function selectTab(nextTab) {
  if (!nextTab) return;
  const nextIdx = tabs.indexOf(nextTab);
  if (nextIdx < 0) return;
  const nextPanel = panels[nextIdx];
  if (nextTab.getAttribute("aria-selected") === "true" && nextPanel && nextPanel.hidden === false) {
    flushTabRenderIfDirty(nextTab.id);
    updateDocumentTitle();
    syncWorkingTimer();
    return;
  }
  for (let i = 0; i < tabs.length; i++) {
    const isSel = tabs[i] === nextTab;
    tabs[i].setAttribute("aria-selected", String(isSel));
    tabs[i].toggleAttribute("focusgroupstart", isSel);
    if (isSel) {
      panels[i].hidden = false;
    } else {
      panels[i].hidden = "until-found";
    }
    panels[i].removeAttribute("tabindex");
  }
  syncTabIndex();
  flushTabRenderIfDirty(nextTab.id);
  updateDocumentTitle();
  syncWorkingTimer();
  try {
    nextTab.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" });
  } catch {
    nextTab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

for (let i = 0; i < tabs.length; i++) {
  const tab = tabs[i];
  const panel = panels[i];
  tab.addEventListener("click", () => selectTab(tab));
  tab.addEventListener("focus", () => selectTab(tab));
  panel.addEventListener("beforematch", () => selectTab(tab));
}

// Synchronous focusgroup fallback when native focusGroup is unavailable
if (needsFocusgroupFallback) {
  tablist.setAttribute("role", "tablist");
  syncTabIndex();
  tablist.addEventListener("keydown", (e) => {
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    const isRtl = typeof getComputedStyle === "function" && getComputedStyle(tablist).direction === "rtl";
    const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
    const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";
    let nextIdx = -1;
    if (e.key === forwardKey) nextIdx = (idx + 1) % tabs.length;
    else if (e.key === backwardKey) nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      selectTab(tabs[nextIdx]);
      tabs[nextIdx].focus();
    }
  });
}

// Scroll-driven animation edge-fade fallback via IntersectionObserver
if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && !CSS.supports("animation-timeline", "scroll()")) {
  const firstTab = tablist.firstElementChild;
  const lastTab = tablist.lastElementChild;
  if (firstTab && lastTab && typeof IntersectionObserver === "function") {
    const obs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          tablist.classList.toggle(
            entry.target === firstTab ? "more-start" : "more-end",
            entry.intersectionRatio < 1
          );
        }
      },
      { root: tablist, threshold: 1, rootMargin: "1px" }
    );
    obs.observe(firstTab);
    obs.observe(lastTab);
  }
}

// ---------- Modal <dialog> Setup (returnValue reset + dirty-edit cancel guard + light-dismiss fallback) ----------
const outsideDialogBox = (e, dlg) => {
  const r = dlg.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
};

for (const dlg of document.querySelectorAll("dialog")) {
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
    dlg.dataset.dirty = "";
    dlg.dataset.confirmClose = "";
    clearDialogAlert(dlg);
    if (dlg.id === "dlg-confirm") {
      pendingConfirmHandler = null;
    }
    queueMicrotask(flushPendingToasts);
  });
  if (dlg.dataset.authoringModal === "1") {
    const markDirty = (ev) => {
      if (!dlg.open) return;
      const t = ev.target;
      if (!t || (t.tagName !== "INPUT" && t.tagName !== "TEXTAREA" && t.tagName !== "SELECT")) return;
      dlg.dataset.dirty = "1";
      dlg.dataset.confirmClose = "";
    };
    dlg.addEventListener("input", markDirty);
    dlg.addEventListener("change", markDirty);
    dlg.addEventListener("cancel", (e) => {
      if (dlg.dataset.dirty === "1") {
        if (dlg.dataset.confirmClose === "1") {
          dlg.dataset.dirty = "";
          dlg.dataset.confirmClose = "";
          return;
        }
        e.preventDefault();
        dlg.dataset.confirmClose = "1";
        setDialogAlert(dlg, "You have unsaved edits. Press Escape again or click Cancel to discard.", "info");
      }
    });
  }
  if (dlg.getAttribute("closedby") === "any" && !("closedBy" in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    dlg.addEventListener("pointerdown", (e) => {
      pressedOutside = e.target === dlg && outsideDialogBox(e, dlg);
    });
    dlg.addEventListener("pointerup", (e) => {
      if (pressedOutside && e.target === dlg && outsideDialogBox(e, dlg)) {
        if (typeof dlg.requestClose === "function") dlg.requestClose();
        else dlg.close();
      }
      pressedOutside = false;
    });
  }
}

document.querySelectorAll("[data-close-dlg]").forEach((btn) => {
  btn.addEventListener("click", () => closeDialog(btn.dataset.closeDlg));
});

// ---------- Sandbox-Proof Form Validation & Submission (works even without allow-forms) ----------
const formHandlers = new Map();

function announceFormError(message) {
  const text = String(message || "").trim();
  if (!text) return;
  const announcer = document.getElementById("form-error-announcer");
  if (announcer) {
    announcer.textContent = "";
    queueMicrotask(() => {
      announcer.textContent = text;
    });
    return;
  }
  announceA11y(text, false);
}

function isControlSkippable(ctrl) {
  if (!ctrl || ctrl.disabled || ctrl.hidden) return true;
  const tag = String(ctrl.tagName || "").toUpperCase();
  if (tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") return true;
  if (tag === "INPUT") {
    const t = String(ctrl.type || "text").toLowerCase();
    if (t === "hidden" || t === "button" || t === "submit" || t === "reset" || t === "image") return true;
  }
  if (typeof ctrl.closest === "function" && ctrl.closest("[hidden]")) return true;
  return false;
}

function getControlLabelText(form, ctrl) {
  let labelEl = null;
  if (ctrl.id && form) {
    try {
      const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(ctrl.id) : ctrl.id.replace(/"/g, '\\"');
      labelEl = form.querySelector(`label[for="${escaped}"]`);
    } catch {}
  }
  if (!labelEl && typeof ctrl.closest === "function") {
    labelEl = ctrl.closest("label");
  }
  const raw =
    (labelEl ? labelEl.textContent : "") ||
    ctrl.getAttribute("aria-label") ||
    ctrl.name ||
    "field";
  return raw.replace(/\*/g, "").trim() || "field";
}

function getControlErrorMessage(form, ctrl) {
  if (isControlSkippable(ctrl)) return "";
  const labelText = getControlLabelText(form, ctrl);
  const tag = String(ctrl.tagName || "").toUpperCase();
  const inputType = tag === "INPUT" ? String(ctrl.type || "text").toLowerCase() : "";
  const isTextLike =
    tag === "TEXTAREA" ||
    (tag === "INPUT" && !["checkbox", "radio", "file", "number", "range", "color", "date", "time"].includes(inputType));

  if (ctrl.required && isTextLike && !String(ctrl.value || "").trim()) {
    return `Please enter required field: ${labelText}.`;
  }
  const v = ctrl.validity;
  if (v && !v.valid) {
    if (v.valueMissing) return `Please enter required field: ${labelText}.`;
    if (v.rangeUnderflow) return `${labelText} must be at least ${ctrl.min}.`;
    if (v.rangeOverflow) return `${labelText} must be at most ${ctrl.max}.`;
    if (v.stepMismatch) return `${labelText} must be a valid increment${ctrl.step ? ` (step ${ctrl.step})` : ""}.`;
    if (v.tooShort) return `${labelText} must be at least ${ctrl.minLength} characters.`;
    if (v.tooLong) return `${labelText} must be at most ${ctrl.maxLength} characters.`;
    if (v.patternMismatch) return `${labelText} format is invalid${ctrl.title ? `: ${ctrl.title}` : ""}.`;
    if (v.typeMismatch) return `Please enter a valid ${inputType || "value"} for ${labelText}.`;
    if (v.badInput) return `Please enter a valid value for ${labelText}.`;
    if (v.customError) return ctrl.validationMessage || `${labelText} is invalid.`;
  }
  return "";
}

function getControlErrorId(ctrl) {
  const base = ctrl.id || ctrl.name || "field";
  return `err-${String(base).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function setControlValidationError(ctrl, message) {
  if (!ctrl) return;
  const errId = getControlErrorId(ctrl);
  const existingDescribedBy = String(ctrl.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((tok) => tok && tok !== errId);

  let errEl = document.getElementById(errId);
  if (message) {
    ctrl.setAttribute("aria-invalid", "true");
    if (!errEl) {
      errEl = document.createElement("div");
      errEl.id = errId;
      errEl.className = "field-error";
      const fieldWrap = typeof ctrl.closest === "function" ? ctrl.closest(".field") : null;
      if (fieldWrap) {
        fieldWrap.appendChild(errEl);
      } else if (typeof ctrl.insertAdjacentElement === "function") {
        ctrl.insertAdjacentElement("afterend", errEl);
      }
    }
    errEl.textContent = message;
    errEl.hidden = false;
    existingDescribedBy.push(errId);
    ctrl.setAttribute("aria-describedby", existingDescribedBy.join(" "));
  } else {
    ctrl.setAttribute("aria-invalid", "false");
    if (errEl) {
      errEl.textContent = "";
      errEl.hidden = true;
    }
    if (existingDescribedBy.length > 0) {
      ctrl.setAttribute("aria-describedby", existingDescribedBy.join(" "));
    } else {
      ctrl.removeAttribute("aria-describedby");
    }
  }
}

function clearFormValidationErrors(form) {
  if (!form) return;
  for (const ctrl of form.querySelectorAll("input, select, textarea")) {
    setControlValidationError(ctrl, "");
  }
}

function bindLiveControlValidation(form, ctrl) {
  if (!ctrl || ctrl._boundLiveValidation) return;
  ctrl._boundLiveValidation = true;
  const syncLive = () => {
    if (ctrl.getAttribute("aria-invalid") === "true") {
      const msg = getControlErrorMessage(form, ctrl);
      if (!msg) setControlValidationError(ctrl, "");
      else setControlValidationError(ctrl, msg);
    }
  };
  ctrl.addEventListener("input", syncLive);
  ctrl.addEventListener("change", syncLive);
  ctrl.addEventListener("blur", () => {
    if (isControlSkippable(ctrl)) {
      setControlValidationError(ctrl, "");
      return;
    }
    let matchesUserInvalid = false;
    try { matchesUserInvalid = ctrl.matches(":user-invalid"); } catch {}
    const msg = getControlErrorMessage(form, ctrl);
    if (msg && (matchesUserInvalid || ctrl.getAttribute("aria-invalid") === "true" || String(ctrl.value || "").length > 0)) {
      setControlValidationError(ctrl, msg);
    } else if (!msg) {
      setControlValidationError(ctrl, "");
    }
  });
}

function reportFormError(form, message) {
  const dlg = form && typeof form.closest === "function" ? form.closest("dialog") : null;
  if (dlg && setDialogAlert(dlg, message, "error")) {
    return;
  }
  showToast(message, true);
}

function validateFormControls(form) {
  if (!form) return true;
  const controls = Array.from(form.querySelectorAll("input, select, textarea"));
  let firstInvalid = null;
  const errors = [];
  for (const ctrl of controls) {
    if (isControlSkippable(ctrl)) {
      setControlValidationError(ctrl, "");
      continue;
    }
    bindLiveControlValidation(form, ctrl);
    const msg = getControlErrorMessage(form, ctrl);
    if (msg) {
      setControlValidationError(ctrl, msg);
      errors.push(msg);
      if (!firstInvalid) firstInvalid = ctrl;
    } else {
      setControlValidationError(ctrl, "");
    }
  }
  if (firstInvalid) {
    const closedDetails = typeof firstInvalid.closest === "function" ? firstInvalid.closest("details:not([open])") : null;
    if (closedDetails) closedDetails.open = true;
    try { firstInvalid.focus(); } catch {}
    const summary = errors.length === 1 ? errors[0] : `${errors[0]} (${errors.length} validation issues)`;
    announceFormError(summary);
    reportFormError(form, summary);
    return false;
  }
  return true;
}

async function executeFormSubmission(form) {
  const handler = formHandlers.get(form.id);
  if (!handler || form._submitting) return;
  const dlg = form && typeof form.closest === "function" ? form.closest("dialog") : null;
  if (dlg) clearDialogAlert(dlg);
  if (!validateFormControls(form)) return;

  const submitBtn = form.querySelector('button[type="submit"], input[type="submit"]');
  const wasDisabled = Boolean(submitBtn?.disabled);
  form._submitting = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.setAttribute("aria-busy", "true");
  }
  try {
    await handler(form);
  } catch (err) {
    reportFormError(form, err?.message || String(err));
  } finally {
    form._submitting = false;
    if (submitBtn) {
      submitBtn.removeAttribute("aria-busy");
      if (!wasDisabled && submitBtn.dataset.lockedDisabled !== "1") {
        submitBtn.disabled = false;
      }
    }
  }
}

function registerFormHandler(formId, handler) {
  formHandlers.set(formId, handler);
  const form = document.getElementById(formId);
  if (form && !form._submitBound) {
    form._submitBound = true;
    for (const ctrl of form.querySelectorAll("input, select, textarea")) {
      bindLiveControlValidation(form, ctrl);
    }
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      executeFormSubmission(form);
    });
  }
}

registerFormHandler("form-confirm", async () => {
  const fn = pendingConfirmHandler;
  if (!fn) {
    closeDialog("dlg-confirm");
    return;
  }
  await fn();
  pendingConfirmHandler = null;
  closeDialog("dlg-confirm");
});

// Delegate submit clicks & IME-safe Enter presses globally because sandboxed iframes without allow-forms drop native form submission
document.addEventListener("click", (e) => {
  const submitBtn =
    e.target && typeof e.target.closest === "function"
      ? e.target.closest('button[type="submit"], input[type="submit"]')
      : null;
  if (!submitBtn || submitBtn.disabled) return;
  const form = submitBtn.form || submitBtn.closest("form");
  if (!form || !formHandlers.has(form.id)) return;
  e.preventDefault();
  executeFormSubmission(form);
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const target = e.target;
  if (!target || target.tagName !== "INPUT") return;
  const inputType = String(target.type || "text").toLowerCase();
  if (["button", "submit", "reset", "checkbox", "radio", "file"].includes(inputType)) return;
  const form = target.form || target.closest("form");
  if (!form || !formHandlers.has(form.id)) return;
  // IME-safe Enter guard (blocks premature submission during CJK composition including WebKit keyCode 229)
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  executeFormSubmission(form);
});

function openNewProjectDialog() {
  applyWorkspaceDefaults(detectedWorkspacePath);
  const bindWrap = document.getElementById("np-bind-current-wrap");
  const bindChk = document.getElementById("np-bind-current");
  if (bindWrap) bindWrap.hidden = !HOST_CONVERSATION_ID;
  if (bindChk) bindChk.checked = false;
  openDialog("dlg-new-project");
}

async function createProjectFromInputs(nameId, wsId, goalId, bindCurrentId, formEl) {
  const name = document.getElementById(nameId).value.trim();
  const workspacePath = document.getElementById(wsId).value.trim();
  const goal = document.getElementById(goalId).value.trim();
  const bindCurrent = Boolean(bindCurrentId && document.getElementById(bindCurrentId)?.checked && HOST_CONVERSATION_ID);
  const submitBtn = formEl?.querySelector('button[type="submit"], input[type="submit"]') || null;
  const prevChildren = submitBtn ? Array.from(submitBtn.childNodes) : null;
  if (submitBtn) {
    setButtonContent(submitBtn, "…", bindCurrent ? "Creating Project…" : "Creating & starting Coordinator…");
  }
  let created = null;
  try {
    const hostPid = await resolveHostProjectIdInUi();
    created = await api("/api/projects/create", {
      name,
      workspacePath,
      goal,
      coordinatorConversationId: bindCurrent ? HOST_CONVERSATION_ID : null,
      bindCurrentAsCoordinator: bindCurrent,
      autoStartCoordinator: !bindCurrent,
      hostProjectId: hostPid || null,
      hostConversationId: HOST_CONVERSATION_ID || null
    });
  } finally {
    if (submitBtn && prevChildren) {
      submitBtn.replaceChildren(...prevChildren);
    }
  }

  lastCoordinatorAttempt = {
    projectId: created?.config?.projectId || "",
    status: created?.coordinatorStatus || "",
    error: created?.coordinatorError || ""
  };

  closeDialog("dlg-new-project");
  if (created?.coordinatorConversationId) {
    if (created.coordinatorSpawned) {
      lastCoordinatorAttempt = null;
      openConversationInHost(created.coordinatorConversationId, "Coordinator");
      showToast(`Initialized "${name}" and started Coordinator chat`);
    } else {
      showToast(`Initialized project "${name}"`);
    }
  } else if (
    created?.coordinatorStatus === "spawn_failed" ||
    created?.coordinatorStatus === "timed_out" ||
    created?.coordinatorStatus === "unavailable"
  ) {
    showToast(
      `Project "${name}" created, but Coordinator did not auto-start (${created.coordinatorError || created.coordinatorStatus}). Click "Start Coordinator" to retry.`,
      true
    );
  } else {
    showToast(`Initialized project "${name}"`);
  }
  await refreshState();
}

registerFormHandler("form-new-project", (form) => createProjectFromInputs("np-name", "np-ws", "np-goal", "np-bind-current", form));
registerFormHandler("form-inline-init", (form) => createProjectFromInputs("inline-np-name", "inline-np-ws", "inline-np-goal", "inline-np-bind-current", form));

// ---------- UI Rendering ----------
function renderEmptyWelcomeCard() {
  const welcomeHost = document.getElementById("overview-welcome-card");
  const dashHost = document.getElementById("overview-dashboard");
  if (welcomeHost) welcomeHost.hidden = false;
  if (dashHost) dashHost.hidden = true;

  if (document.getElementById("form-inline-init")) {
    const existingBindWrap = document.getElementById("inline-np-bind-current-wrap");
    if (existingBindWrap) existingBindWrap.hidden = !HOST_CONVERSATION_ID;
    applyWorkspaceDefaults(detectedWorkspacePath);
    return;
  }
  welcomeHost.replaceChildren();
  const card = document.createElement("div");
  card.className = "card";

  const h2 = document.createElement("h2");
  h2.className = "card-title";
  h2.id = "welcome-init-title";
  h2.textContent = "Welcome to AGY Projects";

  const intro = document.createElement("p");
  intro.className = "muted";
  intro.textContent =
    "Create or bind a workspace project to activate 4-tier context hydration, parallel Git worktree threads, Contextual Hybrid RAG, and automated PR CI healing.";

  const form = document.createElement("form");
  form.id = "form-inline-init";
  form.action = "#";
  form.method = "post";
  form.setAttribute("aria-labelledby", "welcome-init-title");
  form._submitBound = true;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    executeFormSubmission(form);
  });

  const makeField = (id, name, labelTxt, required, placeholder, isIdentifier) => {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const lbl = document.createElement("label");
    lbl.htmlFor = id;
    lbl.textContent = labelTxt;
    if (required) {
      const reqSpan = document.createElement("span");
      reqSpan.setAttribute("aria-hidden", "true");
      reqSpan.textContent = " *";
      lbl.appendChild(reqSpan);
    }
    const inp = document.createElement("input");
    inp.type = "text";
    inp.id = id;
    inp.name = name;
    inp.placeholder = placeholder;
    if (required) {
      inp.required = true;
      inp.setAttribute("aria-invalid", "false");
    }
    if (isIdentifier) {
      inp.setAttribute("autocorrect", "off");
      inp.setAttribute("autocapitalize", "none");
      inp.spellcheck = false;
    }
    bindLiveControlValidation(form, inp);
    wrap.append(lbl, inp);
    return wrap;
  };

  form.append(
    makeField("inline-np-name", "name", "Project Name", true, "e.g. Core Platform", false),
    makeField("inline-np-ws", "workspacePath", "Absolute Workspace Path", true, "/Users/username/code/my-repo", true),
    makeField("inline-np-goal", "goal", "North Star Goal", false, "1-sentence project objective (optional)", false)
  );

  const inlineBindWrap = document.createElement("div");
  inlineBindWrap.id = "inline-np-bind-current-wrap";
  inlineBindWrap.className = "checkbox-row";
  inlineBindWrap.hidden = !HOST_CONVERSATION_ID;
  const inlineBindChk = document.createElement("input");
  inlineBindChk.type = "checkbox";
  inlineBindChk.id = "inline-np-bind-current";
  inlineBindChk.name = "bindCurrentAsCoordinator";
  inlineBindChk.checked = false;
  const inlineBindLbl = document.createElement("label");
  inlineBindLbl.htmlFor = "inline-np-bind-current";
  inlineBindLbl.textContent = "Bind current chat instead of starting a new Coordinator";
  inlineBindWrap.append(inlineBindChk, inlineBindLbl);
  form.appendChild(inlineBindWrap);

  const actions = document.createElement("div");
  actions.className = "cluster mt-sm";
  const btnSubmit = document.createElement("button");
  btnSubmit.type = "submit";
  btnSubmit.id = "btn-empty-init";
  btnSubmit.className = "primary";
  setButtonContent(btnSubmit, "+", "Initialize Project");
  actions.appendChild(btnSubmit);
  form.appendChild(actions);

  card.append(h2, intro, form);
  welcomeHost.appendChild(card);
  applyWorkspaceDefaults(detectedWorkspacePath);
}

const draftReplies = new Map();
const bucketOpenMap = new Map([
  ["waiting_on_you", true],
  ["ready_for_review", true],
  ["suggested", true],
  ["working", true],
  ["landing", true],
  ["paused", true],
  ["idle", false],
  ["resolved", false]
]);
const selectedSuggestedIds = new Set();
let draftGoalText = null;
let lastActiveProjectId = "";
let inspectedThreadId = "";
let lastLoadedBoardKey = "";
let swarmBoardMemberFilter = "";
let showKilledSwarmRoster = false;
let acctMemDetailsTouched = false;
let settingAcctMemOpenProgrammatically = false;
let lastLoadedProjectBoardKey = "";
let lastRenderedSwarmBoardMsgSig = "";
const worktreeInspectedStatus = new Map();

// ---------- Non-Destructive Sync State (Dirty Tracking, Focus Restoration, Stable <select>) ----------
const editorSync = {
  settings: { dirty: false, baseline: null, remoteChanged: false },
  memInstructions: { dirty: false, baseline: null, remoteChanged: false },
  memIndex: { dirty: false, baseline: null, remoteChanged: false },
  acctMem: { dirty: false, baseline: null, remoteChanged: false }
};
const dirtyForms = new Set();

function syncSettingsStickyBar() {
  const bar = document.getElementById("settings-sticky-bar");
  if (bar) {
    bar.hidden = !dirtyForms.has("form-settings");
  }
}

function setSettingsDirty(isDirty) {
  editorSync.settings.dirty = Boolean(isDirty);
  if (isDirty) dirtyForms.add("form-settings");
  else dirtyForms.delete("form-settings");
  syncSettingsStickyBar();
}

function syncMemorySaveButtons() {
  const btnInst = document.getElementById("btn-save-mem-instructions");
  if (btnInst) btnInst.classList.toggle("primary", Boolean(editorSync.memInstructions.dirty));
  const btnIdx = document.getElementById("btn-save-mem-index");
  if (btnIdx) btnIdx.classList.toggle("primary", Boolean(editorSync.memIndex.dirty));
  const btnAcct = document.getElementById("btn-save-acct-mem");
  if (btnAcct) btnAcct.classList.toggle("primary", Boolean(editorSync.acctMem.dirty));
}

function resetAllEditorSyncState() {
  for (const key of Object.keys(editorSync)) {
    editorSync[key].dirty = false;
    editorSync[key].baseline = null;
    editorSync[key].remoteChanged = false;
  }
  dirtyForms.clear();
  syncSettingsStickyBar();
  syncMemorySaveButtons();
  for (const id of [
    "banner-settings-conflict",
    "banner-mem-inst-conflict",
    "banner-mem-index-conflict",
    "banner-acct-mem-conflict"
  ]) {
    const el = document.getElementById(id);
    if (el) {
      el.hidden = true;
      el.replaceChildren();
    }
  }
}

function computeSettingsBaseline(cfg) {
  if (!cfg) return "";
  const ro = cfg.models?.roleOverrides || {};
  return JSON.stringify({
    name: cfg.name ?? "",
    goal: cfg.goal ?? "",
    coordinatorModel: cfg.models?.coordinatorModel || "inherit",
    defaultThreadModel: cfg.models?.defaultThreadModel || "inherit",
    explorer: ro.explorer || "inherit",
    implementer: ro.implementer || "inherit",
    verifier: ro.verifier || "inherit",
    prFixer: ro["pr-fixer"] || ro.pr_fixer || "inherit",
    maxConcurrentThreads: cfg.orchestration?.maxConcurrentThreads ?? 5,
    maxNewThreadsPerDay: cfg.orchestration?.maxNewThreadsPerDay ?? 200,
    idleAutoResolveDays: cfg.orchestration?.idleAutoResolveDays ?? 7,
    defaultWorkspaceMode: cfg.orchestration?.defaultWorkspaceMode || "share",
    executionEngine: cfg.orchestration?.executionEngine || "swarm",
    dispatchClaimTtlSeconds: cfg.orchestration?.dispatchClaimTtlSeconds ?? 600,
    dispatchMatchTtlSeconds: cfg.orchestration?.dispatchMatchTtlSeconds ?? 300,
    requireApprovalBeforeSpawn: cfg.orchestration?.requireApprovalBeforeSpawn !== false,
    autoSpawnSwarmMonitor: cfg.orchestration?.autoSpawnSwarmMonitor === true,
    maxIndexLines: cfg.memory?.maxIndexLines ?? 200,
    maxIndexChars: cfg.memory?.maxIndexChars ?? 16000,
    autoPinLibraryTokenThreshold: cfg.memory?.autoPinLibraryTokenThreshold ?? 15000,
    embeddingProvider: cfg.memory?.embeddingProvider || "",
    cloudEmbeddingModel: cfg.memory?.cloudEmbeddingModel || "",
    contextualHeaderMode: cfg.memory?.contextualHeaderMode || "structural_offline",
    cloudPaidTierConfirmed: Boolean(cfg.memory?.cloudPaidTierConfirmed),
    sandboxMode: cfg.environment?.sandboxMode || "inherit",
    networkPolicy: cfg.environment?.networkPolicy || "inherit",
    setupCommand: cfg.environment?.setupCommand || "",
    envVars: Object.entries(cfg.environment?.envVars || {}).map(([k, v]) => `${k}=${v}`).join("\n"),
    secretRefs: Array.isArray(cfg.environment?.secretRefs) ? cfg.environment.secretRefs.join(", ") : ""
  });
}

function renderConflictBanner(bannerId, label, visible, onReload) {
  const el = document.getElementById(bannerId);
  if (!el) return;
  if (!visible) {
    el.hidden = true;
    el.replaceChildren();
    return;
  }
  el.hidden = false;
  const msg = document.createElement("span");
  msg.textContent = `${label} updated on disk — your unsaved edits are preserved.`;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "small";
  btn.textContent = "Reload";
  btn.addEventListener("click", () => {
    onReload();
    showToast(`Reloaded ${label} from disk`);
  });
  el.replaceChildren(msg, btn);
}

function syncSelectOptions(selectEl, optionsSpec, desiredValue) {
  if (!selectEl) return;
  const signature = JSON.stringify(optionsSpec);
  if (document.activeElement === selectEl) {
    if (!selectEl._deferredSyncBound) {
      selectEl._deferredSyncBound = true;
      selectEl.addEventListener("blur", () => {
        if (selectEl._pendingSync) {
          const pending = selectEl._pendingSync;
          selectEl._pendingSync = null;
          syncSelectOptions(selectEl, pending.optionsSpec, pending.desiredValue);
        }
      });
    }
    selectEl._pendingSync = { optionsSpec, desiredValue };
    return;
  }
  selectEl._pendingSync = null;
  if (selectEl.dataset.optionsSig !== signature) {
    selectEl.replaceChildren();
    for (const item of optionsSpec) {
      const opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.label;
      selectEl.appendChild(opt);
    }
    selectEl.dataset.optionsSig = signature;
  }
  const nextVal = String(desiredValue ?? "");
  if (selectEl.value !== nextVal) {
    selectEl.value = nextVal;
  }
}

function captureFocusSnapshot(root) {
  if (!root || getOpenModalDialog()) return null;
  const active = document.activeElement;
  if (!active || active === document.body || !root.contains(active)) return null;
  const focusKey = active.getAttribute("data-focus-key") || "";
  const replyTid = active.getAttribute("data-reply-tid") || "";
  const elId = active.id || "";
  if (!focusKey && !replyTid && !elId) return null;
  let selStart = null;
  let selEnd = null;
  try {
    if (typeof active.selectionStart === "number" && typeof active.selectionEnd === "number") {
      selStart = active.selectionStart;
      selEnd = active.selectionEnd;
    }
  } catch {}
  return { focusKey, replyTid, elId, selStart, selEnd };
}

function restoreFocusSnapshot(root, snap) {
  if (!root || !snap || getOpenModalDialog()) return;
  const cur = document.activeElement;
  if (cur && cur !== document.body && cur.isConnected && root.contains(cur)) {
    return;
  }
  let target = null;
  if (snap.focusKey) {
    target = Array.from(root.querySelectorAll("[data-focus-key]")).find(
      (el) => el.getAttribute("data-focus-key") === snap.focusKey
    ) || null;
  }
  if (!target && snap.replyTid) {
    target = Array.from(root.querySelectorAll("[data-reply-tid]")).find(
      (el) => el.getAttribute("data-reply-tid") === snap.replyTid
    ) || null;
  }
  if (!target && snap.elId) {
    target = document.getElementById(snap.elId);
    if (target && !root.contains(target)) target = null;
  }
  if (!target || target.disabled) return;
  try {
    target.focus({ preventScroll: true });
  } catch {
    try { target.focus(); } catch {}
  }
  if (snap.selStart !== null && snap.selEnd !== null && typeof target.setSelectionRange === "function") {
    try {
      target.setSelectionRange(snap.selStart, snap.selEnd);
    } catch {}
  }
}

function openConversationInHost(convId, label) {
  if (!convId) {
    showToast(`No bound conversation ID yet for ${label || "this thread"}.`, true);
    return false;
  }
  if (window.sidecar?.ui && typeof window.sidecar.ui.toggleConversation === "function") {
    window.sidecar.ui.toggleConversation(convId);
    showToast(`Focused ${label || "conversation"} in chat.`);
    return true;
  }
  showToast(`Conversation ID: ${convId}`);
  return false;
}

async function openCoordinatorChat() {
  const cfg = state.config;
  if (!cfg) return;
  if (cfg.coordinatorConversationId) {
    openConversationInHost(cfg.coordinatorConversationId, "Coordinator");
    return;
  }
  try {
    showToast("Ensuring Swarm Coordinator session…");
    const hostPid = await resolveHostProjectIdInUi();
    const res = await api("/api/coordinator/ensure", {
      projectId: cfg.projectId,
      autoSpawn: true,
      hostProjectId: hostPid || null,
      hostConversationId: HOST_CONVERSATION_ID || null
    });
    const newId = res?.coordinatorConversationId || "";
    if (newId) {
      lastCoordinatorAttempt = null;
      openConversationInHost(newId, "Coordinator");
      await refreshState();
      return;
    }
    lastCoordinatorAttempt = {
      projectId: cfg.projectId,
      status: res?.timedOut ? "timed_out" : "spawn_failed",
      error: res?.error || "Coordinator launch returned no conversation ID. Click Start Coordinator to retry."
    };
    showToast(lastCoordinatorAttempt.error, true);
    if (state.config?.projectId === cfg.projectId) {
      renderOverview(state.config, state.threads || []);
    }
  } catch (err) {
    lastCoordinatorAttempt = {
      projectId: cfg.projectId,
      status: "spawn_failed",
      error: err?.message || "Could not launch Coordinator chat"
    };
    showToast(lastCoordinatorAttempt.error, true);
    if (state.config?.projectId === cfg.projectId) {
      renderOverview(state.config, state.threads || []);
    }
  }
}

async function startSuggestedThreadFromUi(thread, opts = {}) {
  if (!thread) return;
  const verb = opts && opts.isRetry ? "Retrying" : "Started";
  if (shouldDispatchViaSwarmUi()) {
    let res;
    try {
      res = await api("/api/threads/action", {
        action: "start",
        threadId: thread.thread_id,
        autoStartCoordinator: true,
        launchViaSwarm: true,
        launchHeadless: false
      });
    } catch (err) {
      showToast(err.message || `Failed to dispatch ${thread.title}`, true);
      throw err;
    }
    if (res?.relayTimedOut) {
      showToast(`Swarm dispatch queued (relay timed out): ${thread.title}`, true);
    } else if (res?.headlessAuthMissing) {
      showToast("Headless SDK requires GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=1). Use native Chat instead.", true);
    } else if (res?.dispatchedVia === "swarm") {
      showToast(`Dispatched ${thread.title} to Swarm Coordinator`);
    } else {
      showToast(`${verb} ${thread.title}`);
    }
    await refreshState();
    return;
  }
  const engine = state?.config?.orchestration?.executionEngine || "swarm";
  const headlessReady = Boolean(state.diagnostics?.connectors?.headlessSdk?.ok);
  const preferSubagent = engine === "subagent";
  const preferHeadless = engine === "headless" || (!preferSubagent && headlessReady);
  if (preferHeadless) {
    const res = await api("/api/threads/action", {
      action: "start",
      threadId: thread.thread_id,
      executionBackend: "headless",
      launchHeadless: true
    });
    if (res.headlessAuthMissing) {
      showToast("Headless SDK requires GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=1). Use native Chat instead.", true);
    } else {
      showToast(`${verb} ${thread.title}`);
    }
    await refreshState();
    return;
  }
  if (window.sidecar?.agent && typeof window.sidecar.agent.startConversation === "function") {
    const prompt = [
      `Execute AGY Project task "${thread.title}" (threadId: ${thread.thread_id}, role: ${thread.role}) in workspace ${state.workspacePath}.`,
      thread.description ? `\nTask Brief:\n${thread.description}` : "",
      `\nReport progress and completion via update_thread_state(workspacePath="${state.workspacePath}", threadId="${thread.thread_id}", ...).`
    ].join("\n");
    const started = await window.sidecar.agent.startConversation(prompt, thread.title);
    const newConvId = started?.conversationId || started?.response?.conversationId || started?.response?.newConversation?.conversationId || "";
    await api("/api/threads/action", {
      action: "start",
      threadId: thread.thread_id,
      conversationId: newConvId || undefined,
      executionBackend: "subagent",
      launchHeadless: false
    });
    if (newConvId) {
      openConversationInHost(newConvId, thread.title);
    } else {
      showToast(`${verb} ${thread.title} in native chat`);
    }
    await refreshState();
    return;
  }
  const res = await api("/api/threads/action", {
    action: "start",
    threadId: thread.thread_id,
    executionBackend: preferSubagent ? "subagent" : "headless",
    launchHeadless: !preferSubagent
  });
  if (res.headlessAuthMissing) {
    showToast("Headless SDK requires GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=1). Use native Chat instead.", true);
  } else {
    showToast(`${verb} ${thread.title}`);
  }
  await refreshState();
}

function shouldDispatchViaSwarmUi() {
  const engine = state?.config?.orchestration?.executionEngine;
  const unsupported = state?.swarm?.unsupportedReason || state?.diagnostics?.connectors?.builtinSwarm?.unsupportedReason;
  if (unsupported) return false;
  if (engine === "swarm") return true;
  if (engine === "headless" || engine === "subagent") return false;
  return Boolean(
    state?.diagnostics?.connectors?.builtinSwarm?.ok ||
      state?.swarm?.active ||
      state?.swarm?.verifiedCapable ||
      state?.config?.coordinatorConversationId
  );
}

async function startSuggestedBatchFromUi({ mode = "all", threadIds = [] } = {}) {
  if (shouldDispatchViaSwarmUi()) {
    const payload =
      mode === "selected"
        ? { action: "start_selected", threadIds: Array.from(threadIds || []), autoStartCoordinator: true, launchViaSwarm: true, launchHeadless: false }
        : { action: "start_all", autoStartCoordinator: true, launchViaSwarm: true, launchHeadless: false };
    let res;
    try {
      res = await api("/api/threads/action", payload);
    } catch (err) {
      showToast(err.message || "Failed to dispatch tasks to Swarm", true);
      throw err;
    }
    selectedSuggestedIds.clear();
    const failNote =
      res?.partialFailure && Array.isArray(res.failures) && res.failures.length > 0
        ? ` (${res.failures.length} failed: ${res.failures[0].error})`
        : "";
    if (res?.headlessAuthMissing) {
      showToast("Headless SDK requires GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=1). Use native Chat instead.", true);
    } else if (res?.dispatchedVia === "swarm") {
      const cnt = res.dispatchCount ?? res.startedCount ?? 0;
      showToast(
        (mode === "selected"
          ? `Dispatched ${cnt} selected task(s) to Swarm Coordinator`
          : `Dispatched ${cnt} task(s) to Swarm Coordinator`) + failNote,
        Boolean(failNote)
      );
    } else {
      showToast(
        (mode === "selected"
          ? `Started ${res.startedCount} selected task(s)`
          : `Started ${res.startedCount} task(s)`) + failNote,
        Boolean(failNote)
      );
    }
    await refreshState();
    return;
  }
  const engine = state?.config?.orchestration?.executionEngine || "swarm";
  const headlessReady = Boolean(state.diagnostics?.connectors?.headlessSdk?.ok);
  const hasNativeChat = Boolean(
    window.sidecar?.agent && typeof window.sidecar.agent.startConversation === "function"
  );
  const useNativeSubagent = engine === "subagent" || (engine !== "headless" && !headlessReady && hasNativeChat);
  if (useNativeSubagent && hasNativeChat) {
    const allThreads = Array.isArray(state.threads) ? state.threads : [];
    const idSet = new Set((threadIds || []).map(String));
    const targets = allThreads.filter(
      (t) => t.ui_bucket === "suggested" && (mode === "all" || idSet.has(String(t.thread_id)))
    );
    let startedCount = 0;
    for (const t of targets) {
      try {
        await startSuggestedThreadFromUi(t);
        startedCount++;
      } catch (err) {
        showToast(err.message || "Failed to start task", true);
        break;
      }
    }
    selectedSuggestedIds.clear();
    if (targets.length === 0) showToast("Started 0 task(s)");
    else if (startedCount > 0) showToast(`Started ${startedCount} task(s) in native chat`);
    return;
  }

  const useHeadless = engine !== "subagent";
  const payload =
    mode === "selected"
      ? {
          action: "start_selected",
          threadIds: Array.from(threadIds || []),
          executionBackend: useHeadless ? "headless" : "subagent",
          launchHeadless: useHeadless
        }
      : {
          action: "start_all",
          executionBackend: useHeadless ? "headless" : "subagent",
          launchHeadless: useHeadless
        };
  const res = await api("/api/threads/action", payload);
  selectedSuggestedIds.clear();
  const failNote =
    res?.partialFailure && Array.isArray(res.failures) && res.failures.length > 0
      ? ` (${res.failures.length} failed: ${res.failures[0].error})`
      : "";
  if (res.headlessAuthMissing) {
    showToast("Headless SDK requires GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=1). Use native Chat instead.", true);
  } else {
    showToast(
      (mode === "selected"
        ? `Started ${res.startedCount} selected task(s)`
        : `Started ${res.startedCount} task(s)`) + failNote,
      Boolean(failNote)
    );
  }
  await refreshState();
}

async function sendThreadReplyOrSteer(thread, messageText) {
  const msg = String(messageText || "").trim();
  if (!msg) return;
  if (thread?.swarm_member_name) {
    if (thread.swarm_state === "killed") {
      throw new Error(`Cannot steer killed Swarm worker @${thread.swarm_member_name}.`);
    }
    const res = await api("/api/threads/action", {
      action: "steer",
      threadId: thread.thread_id,
      message: msg
    });
    draftReplies.delete(thread.thread_id);
    if (res?.relayTimedOut) {
      showToast(`Steer queued for @${thread.swarm_member_name} (Coordinator relay timed out)`, true);
    } else {
      showToast(`Sent steering message to @${thread.swarm_member_name}`);
    }
    await refreshState();
    return;
  }
  if (thread?.execution_backend === "swarm" && !thread.swarm_member_name) {
    const combinedPrompt = [
      thread.description ? String(thread.description).trim() : "",
      `User Follow-up Instruction:\n${msg}`
    ].filter(Boolean).join("\n\n");
    const res = await api("/api/threads/action", {
      action: "start",
      threadId: thread.thread_id,
      prompt: combinedPrompt,
      autoStartCoordinator: true,
      launchViaSwarm: true,
      launchHeadless: false
    });
    draftReplies.delete(thread.thread_id);
    if (res?.relayTimedOut) {
      showToast(`Swarm launch queued for ${thread.title} (Coordinator relay timed out)`, true);
    } else {
      showToast(`Dispatched ${thread.title} to Swarm Coordinator`);
    }
    await refreshState();
    return;
  }
  const res = await api("/api/threads/action", {
    action: "steer",
    threadId: thread.thread_id,
    message: msg,
    launchHeadlessFallback: !thread.conversation_id
  });
  if (thread.conversation_id && window.sidecar?.agent && typeof window.sidecar.agent.sendMessage === "function") {
    try {
      await window.sidecar.agent.sendMessage(msg, thread.conversation_id);
    } catch {}
  }
  draftReplies.delete(thread.thread_id);
  if (res.headlessAuthMissing) {
    showToast("Headless SDK requires GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=1). Use native Chat instead.", true);
  } else {
    showToast(`Sent steering message to ${thread.title}`);
  }
  await refreshState();
}

function isSwarmThread(t) {
  return Boolean(t && (t.swarm_member_name || t.swarm_origin_coordinator_id || t.execution_backend === "swarm"));
}

function isLiveSwarmWorker(t) {
  if (!t || !t.swarm_member_name) return false;
  if (t.swarm_state === "killed" || t.ui_bucket === "resolved") return false;
  const activeCoord = state.swarm?.coordinatorConversationId || state.config?.coordinatorConversationId;
  if (t.swarm_origin_coordinator_id && activeCoord && t.swarm_origin_coordinator_id !== activeCoord) return false;
  return Boolean(t.swarm_state === "working" || t.swarm_state === "waiting" || t.execution_backend === "swarm");
}

function openSwitchModelDialog(thread) {
  if (!thread) return;
  document.getElementById("sm-thread-id").value = thread.thread_id;
  document.getElementById("sm-target-label").textContent =
    `@${thread.swarm_member_name || "worker"} — ${thread.title} (current: ${thread.swarm_model || "inherit"})`;
  const sel = document.getElementById("sm-model");
  const customInp = document.getElementById("sm-custom-model");
  const curModel = thread.swarm_model || "inherit";
  if (sel && Array.from(sel.options).some((o) => o.value === curModel)) {
    sel.value = curModel;
    if (customInp) customInp.value = "";
  } else if (sel) {
    sel.value = "inherit";
    if (customInp) customInp.value = curModel !== "inherit" ? curModel : "";
  }
  openDialog("dlg-switch-model");
}

function openKillWorkerDialog(thread) {
  if (!thread) return;
  document.getElementById("kw-thread-id").value = thread.thread_id;
  const wsNote =
    thread.workspace_mode && thread.workspace_mode !== "inherit"
      ? ` and permanently delete its isolated '${thread.workspace_mode}' workspace copy`
      : "";
  document.getElementById("kw-confirm-msg").textContent =
    `Permanently kill Swarm worker @${thread.swarm_member_name || thread.title}${wsNote}? Killed workers cannot be revived.`;
  openDialog("dlg-kill-worker");
}

function formatBoardPreviewText(t) {
  if (!t) return "";
  if (t.swarm_last_message) {
    let msg = String(t.swarm_last_message).trim();
    if (t.swarm_member_name) {
      const escName = t.swarm_member_name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mentionRe = new RegExp(`^(?:@${escName}\\s+){1,2}`, "i");
      msg = msg.replace(mentionRe, "");
    }
    return `Board: ${msg}`;
  }
  if (Number(t.swarm_last_seq || 0) > 0) {
    return `Board seq #${t.swarm_last_seq}`;
  }
  return "";
}

function appendThreadCardBadges(badgeGroup, t, opts = {}) {
  if (!badgeGroup || !t) return;
  const bucketKey = opts.bucketKey || t.ui_bucket;
  const prs = Array.isArray(opts.prs) ? opts.prs : [];
  if (bucketKey === "ready_for_review") {
    const matchPr = prs.find((pr) => pr.thread_id === t.thread_id);
    if (matchPr) {
      const prBadge = document.createElement("span");
      prBadge.className = `badge ${matchPr.ci_status === "passing" ? "ok" : matchPr.ci_status === "pending" ? "warn" : "err"}`;
      prBadge.textContent = `${matchPr.merge_order_rank ? `#${matchPr.merge_order_rank} · ` : ""}PR #${matchPr.pr_number} · ${matchPr.ci_status}`;
      badgeGroup.appendChild(prBadge);
    }
  }
  if (isSwarmThread(t) && t.swarm_state) {
    const sBadge = document.createElement("span");
    sBadge.className = `badge ${t.swarm_state === "working" ? "ok" : t.swarm_state === "killed" ? "err" : ""}`;
    sBadge.textContent = `Swarm: ${t.swarm_state}`;
    badgeGroup.appendChild(sBadge);
  } else {
    const bucketLabels = {
      waiting_on_you: "Waiting on You",
      ready_for_review: "Ready for Review",
      working: "Working",
      landing: "Ready to Merge",
      suggested: "Suggested",
      paused: "Paused",
      idle: "Idle",
      resolved: "Resolved"
    };
    const b = document.createElement("span");
    b.className = `badge ${bucketKey === "waiting_on_you" ? "warn" : (bucketKey === "working" || bucketKey === "ready_for_review" || bucketKey === "landing") ? "ok" : ""}`;
    b.textContent = bucketLabels[bucketKey] || String(bucketKey || "");
    badgeGroup.appendChild(b);
  }
  if (t.active_dispatch_id) {
    const dispBadge = document.createElement("span");
    dispBadge.className = "badge warn";
    dispBadge.textContent = "Dispatching…";
    badgeGroup.appendChild(dispBadge);
  }
}

function buildThreadSubtitleEl(t, opts = {}) {
  const repoById = opts.repoById;
  const el = document.createElement("div");
  el.className = "muted mono text-xs mt-xs";
  const parts = [];
  if (t.ui_bucket === "working") {
    const refTs = Date.parse(t.working_since || t.created_at || t.updated_at || "");
    const sec = Number.isFinite(refTs) ? Math.max(0, Math.floor((Date.now() - refTs) / 1000)) : 0;
    const timerSpan = document.createElement("span");
    if (Number.isFinite(refTs)) {
      timerSpan.setAttribute("data-working-since", String(refTs));
    }
    timerSpan.textContent = `Running ${formatElapsedSeconds(sec)}`;
    el.appendChild(timerSpan);
  } else if (t.updated_at) {
    el.append(document.createTextNode("Updated "), formatTimestampEl(t.updated_at));
  }
  const roleMap = {
    explorer: "explorer",
    implementer: "implementer",
    verifier: "verifier",
    "pr-fixer": "pr-fixer",
    pr_fixer: "pr-fixer"
  };
  parts.push(roleMap[t.role] || t.role || "worker");
  if (t.swarm_member_name && !String(t.title || "").includes(t.swarm_member_name)) {
    parts.push(`@${t.swarm_member_name}`);
  }
  const effectiveModel = (t.swarm_model && t.swarm_model !== "inherit")
    ? t.swarm_model
    : (t.model && t.model !== "inherit" ? t.model : "");
  if (effectiveModel) parts.push(effectiveModel);
  if (t.workspace_mode) parts.push(t.workspace_mode);
  const repoName = t.repo_id && repoById?.get(t.repo_id);
  if (repoName) parts.push(repoName);
  if (t.branch_name) parts.push(t.branch_name);
  if (parts.length > 0) {
    if (el.childNodes.length > 0) el.appendChild(document.createTextNode(" · "));
    el.appendChild(document.createTextNode(parts.join(" · ")));
  }
  return el;
}

function appendSwarmWorkerActionButtons(container, t) {
  if (!isLiveSwarmWorker(t)) return;
  const targetName = t.swarm_member_name ? `@${t.swarm_member_name}` : t.title;
  if (t.swarm_state === "waiting") {
    const btnModel = document.createElement("button");
    btnModel.type = "button";
    btnModel.className = "small";
    btnModel.setAttribute("aria-label", `Switch model for ${targetName}`);
    setButtonContent(btnModel, "⇄", "Model");
    btnModel.addEventListener("click", () => openSwitchModelDialog(t));
    container.appendChild(btnModel);
  }
  if (t.swarm_state === "working" || t.swarm_state === "waiting") {
    const btnKill = document.createElement("button");
    btnKill.type = "button";
    btnKill.className = "btn-quiet-danger small";
    btnKill.setAttribute("aria-label", `Kill worker ${targetName}`);
    setButtonContent(btnKill, "✕", "Kill Worker");
    btnKill.addEventListener("click", () => openKillWorkerDialog(t));
    container.appendChild(btnKill);
  }
}

async function loadThreadSwarmBoard(threadId, opts = {}) {
  const sec = document.getElementById("td-swarm-board-section");
  const list = document.getElementById("td-swarm-board-list");
  if (!sec || !list || !threadId) return;
  const thread = (state.threads || []).find((x) => x.thread_id === threadId);
  if (!isSwarmThread(thread)) {
    sec.hidden = true;
    list.replaceChildren();
    list.dataset.msgSig = "";
    return;
  }
  sec.hidden = false;
  const boardKey = `${threadId}:${Number(thread?.swarm_last_seq || 0)}:${String(thread?.swarm_state || "")}:${Number(state.swarm?.head || 0)}`;
  if (!opts.force && lastLoadedBoardKey === boardKey && list.childElementCount > 0) {
    return;
  }
  if (list.childElementCount === 0) {
    const loading = document.createElement("li");
    loading.className = "muted";
    loading.textContent = "Loading Swarm board messages…";
    list.replaceChildren(loading);
  }
  try {
    const res = await api(`/api/swarm/thread-board?threadId=${encodeURIComponent(threadId)}&limit=100`, undefined, { timeoutMs: 30000 });
    if (inspectedThreadId !== threadId) return;
    lastLoadedBoardKey = `${threadId}:${Number(thread?.swarm_last_seq || 0)}:${String(thread?.swarm_state || "")}:${Number(state.swarm?.head || 0)}`;
    const msgs = Array.isArray(res?.messages) ? res.messages : [];
    const nextSig = JSON.stringify({
      unsupported: res?.unsupportedReason || "",
      msgs: msgs.map((m) => [m.seq, m.agent, m.time, m.text])
    });
    if (!opts.force && list.dataset.msgSig === nextSig && list.childElementCount > 0) {
      return;
    }
    if (!opts.force && hasSelectionInside(list)) {
      return;
    }
    const prevScroll = list.scrollTop;
    const wasNearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 20;
    list.dataset.msgSig = nextSig;
    list.replaceChildren();
    if (res?.unsupportedReason) {
      const note = document.createElement("li");
      note.className = "muted";
      note.textContent = `Swarm board unavailable (${res.unsupportedReason}).`;
      list.appendChild(note);
      return;
    }
    if (msgs.length === 0) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "No Swarm board messages recorded for this worker yet.";
      list.appendChild(empty);
      return;
    }
    for (const m of msgs) {
      const item = document.createElement("li");
      item.className = "td-board-msg";
      const hdr = document.createElement("div");
      hdr.className = "muted mono";
      hdr.appendChild(document.createTextNode(`#${m.seq} • ${m.agent || "member"}`));
      if (m.time) {
        hdr.appendChild(document.createTextNode(" • "));
        hdr.appendChild(formatTimestampEl(m.time));
      }
      const txt = document.createElement("div");
      txt.className = "pre-wrap break-anywhere mt-xs";
      txt.textContent = String(m.text || "");
      item.append(hdr, txt);
      list.appendChild(item);
    }
    list.scrollTop = wasNearBottom ? list.scrollHeight : prevScroll;
  } catch (err) {
    if (inspectedThreadId !== threadId) return;
    setDialogAlert("dlg-thread-detail", `Could not load Swarm board: ${err.message || "error"}`, "error");
    if (list.childElementCount === 0) {
      const errItem = document.createElement("li");
      errItem.className = "muted";
      errItem.textContent = `Could not load Swarm board: ${err.message || "error"}`;
      list.replaceChildren(errItem);
    }
  }
}

function populateThreadDetailModal(thread, opts = {}) {
  if (!thread) return;
  const isLiveRefresh = Boolean(opts.isLiveRefresh);
  const isSameThread = inspectedThreadId === thread.thread_id;
  inspectedThreadId = thread.thread_id;

  const dlg = document.getElementById("dlg-thread-detail");
  const dlgBody = dlg ? dlg.querySelector(".dialog-body") : null;
  const telPre = document.getElementById("td-telemetry");
  const boardList = document.getElementById("td-swarm-board-list");
  const prevBodyScroll = dlgBody ? dlgBody.scrollTop : 0;
  const prevTelScroll = telPre ? telPre.scrollTop : 0;
  const prevBoardScroll = boardList ? boardList.scrollTop : 0;

  const titleEl = document.getElementById("dlg-td-title");
  if (titleEl && titleEl.textContent !== thread.title) {
    titleEl.textContent = thread.title;
  }
  const steerIdEl = document.getElementById("steer-thread-id");
  if (steerIdEl && steerIdEl.value !== thread.thread_id) {
    steerIdEl.value = thread.thread_id;
  }

  const btnOpenConv = document.getElementById("btn-td-open-conv");
  if (btnOpenConv) {
    btnOpenConv.hidden = !thread.conversation_id;
    setButtonContent(
      btnOpenConv,
      "↗",
      isSwarmThread(thread) ? "Open Worker Chat" : "Open Subagent Conversation"
    );
  }

  let globs = [];
  try {
    globs = Array.isArray(thread.owned_globs) ? thread.owned_globs : JSON.parse(thread.owned_globs_json || "[]");
  } catch {}

  const metaLines = [
    `Thread ID: ${thread.thread_id} | Role: ${thread.role} | Bucket: ${thread.ui_bucket} (${thread.server_status})`,
    `Conversation: ${thread.conversation_id || "(Headless SDK / Pending)"} | Model: ${thread.model || "inherit"}`,
    ...(thread.swarm_member_name || thread.execution_backend === "swarm"
      ? [
          `Swarm Member: @${thread.swarm_member_name || "(unassigned)"} | Swarm State: ${thread.swarm_state || "n/a"} | Swarm Model: ${thread.swarm_model || "inherit"}${thread.active_dispatch_id ? ` | Active Dispatch: ${thread.active_dispatch_id}` : ""}`
        ]
      : []),
    `Workspace Mode: ${thread.workspace_mode}${thread.branch_name ? ` | Branch: ${thread.branch_name}` : ""}`,
    ...(thread.worktree_path ? [`Worktree: ${thread.worktree_path}`] : []),
    ...(globs.length ? [`Owned Globs: ${globs.join(", ")}`] : []),
    `Estimated Tokens: ${(thread.token_usage_est || 0).toLocaleString()}`
  ];
  const nextMetaText = metaLines.join("\n");
  const metaEl = document.getElementById("td-meta");
  if (metaEl && metaEl.textContent !== nextMetaText) {
    metaEl.textContent = nextMetaText;
  }

  const wtSection = document.getElementById("td-worktree-section");
  const wtListEl = document.getElementById("td-worktree-list");
  const wtStatusEl = document.getElementById("td-wt-status");
  if (wtSection && wtListEl) {
    const wtEntries =
      thread.worktrees && typeof thread.worktrees === "object"
        ? Object.values(thread.worktrees).filter((e) => e && e.worktreePath)
        : [];
    const hasRepos = Array.isArray(state.repositories) && state.repositories.length > 0;
    const showWt = Boolean(thread.worktree_path || wtEntries.length > 0 || (hasRepos && thread.workspace_mode === "worktree"));
    wtSection.hidden = !showWt;
    if (showWt) {
      const inspected = worktreeInspectedStatus.get(thread.thread_id);
      const lines = wtEntries.length
        ? wtEntries.map((e) => `${e.repoName || e.repoId}: ${e.worktreePath} (${e.branchName || ""})`)
        : thread.worktree_path
          ? [thread.worktree_path]
          : ["No worktree materialized yet (click Inspect Status to check)."];
      const nextWtListText = lines.join("\n");
      if (!isLiveRefresh || !inspected) {
        if (wtListEl.textContent !== nextWtListText) {
          wtListEl.textContent = nextWtListText;
        }
      }
      if (wtStatusEl) {
        if (inspected) {
          wtStatusEl.textContent = inspected;
          wtStatusEl.hidden = false;
        } else if (!isLiveRefresh || !isSameThread) {
          wtStatusEl.textContent = "";
          wtStatusEl.hidden = true;
        }
      }
    } else if (wtStatusEl && (!isLiveRefresh || !isSameThread)) {
      wtStatusEl.textContent = "";
      wtStatusEl.hidden = true;
    }
  }

  let telemetry = [];
  try {
    telemetry = Array.isArray(thread.live_telemetry)
      ? thread.live_telemetry
      : JSON.parse(thread.live_telemetry_json || "[]");
  } catch {}
  const isSwarm = isSwarmThread(thread);
  const hideEmptySwarmTelemetry = isSwarm && telemetry.length === 0;
  if (telPre) {
    telPre.hidden = hideEmptySwarmTelemetry;
  }
  if (!hideEmptySwarmTelemetry) {
    const telLines = telemetry.length
      ? telemetry.map((ev) => `[${ev.at || ""}] (${ev.type || "event"}) ${ev.tool ? ev.tool + " " : ""}${ev.text || ev.args || ""}`.trim())
      : [thread.blocking_question || thread.last_summary || thread.description || "No telemetry events recorded yet."];
    const nextTelText = telLines.join("\n");
    const telCodeEl = document.getElementById("td-telemetry-code");
    if (telCodeEl && telCodeEl.textContent !== nextTelText) {
      const telWasAtBottom = telPre ? (telPre.scrollHeight - telPre.scrollTop - telPre.clientHeight < 20) : false;
      telCodeEl.textContent = nextTelText;
      if (telPre) {
        telPre.scrollTop = isLiveRefresh && !telWasAtBottom ? prevTelScroll : (telWasAtBottom ? telPre.scrollHeight : prevTelScroll);
      }
    }
  }

  const sec = document.getElementById("td-swarm-board-section");
  if (sec) {
    sec.hidden = !isSwarm;
    if (!sec.hidden && dlg?.open) {
      loadThreadSwarmBoard(thread.thread_id).catch(() => {});
    }
  }

  const isKilledSwarm = Boolean(thread?.swarm_member_name && thread.swarm_state === "killed");
  const steerInput = document.getElementById("steer-input");
  const steerBtn = document.getElementById("btn-submit-steer");
  const steerHint = document.getElementById("steer-form-hint");
  if (steerInput) steerInput.disabled = isKilledSwarm;
  if (steerBtn) steerBtn.disabled = isKilledSwarm;
  if (steerBtn) {
    if (isKilledSwarm) steerBtn.dataset.lockedDisabled = "1";
    else delete steerBtn.dataset.lockedDisabled;
  }
  if (steerHint) {
    const nextHint = isKilledSwarm
      ? `Worker @${thread.swarm_member_name} is killed and cannot be steered. Start a new thread to continue.`
      : "Dispatches to the Swarm Coordinator board, Sidecar SDK, or headless worker.";
    if (steerHint.textContent !== nextHint) steerHint.textContent = nextHint;
    steerHint.classList.toggle("text-warn", isKilledSwarm);
    steerHint.classList.toggle("muted", !isKilledSwarm);
  }

  if (isLiveRefresh) {
    if (dlgBody) dlgBody.scrollTop = prevBodyScroll;
    if (boardList) boardList.scrollTop = prevBoardScroll;
  }
}

function openThreadDetailDialog(thread) {
  lastLoadedBoardKey = "";
  populateThreadDetailModal(thread, { isLiveRefresh: false });
  openDialog("dlg-thread-detail");
  const dlgBody = document.querySelector("#dlg-thread-detail .dialog-body");
  if (dlgBody) dlgBody.scrollTop = 0;
  loadThreadSwarmBoard(thread.thread_id, { force: true }).catch(() => {});
}

function hasSelectionInside(el) {
  if (!el || typeof window.getSelection !== "function") return false;
  try {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return false;
    return el.contains(sel.anchorNode) || el.contains(sel.focusNode);
  } catch {
    return false;
  }
}

async function loadProjectSwarmBoard(opts = {}) {
  const dlg = document.getElementById("dlg-swarm-board");
  const sumEl = document.getElementById("sb-summary");
  const rosterEl = document.getElementById("sb-roster");
  const msgBox = document.getElementById("sb-messages");
  if (!sumEl || !rosterEl || !msgBox) return;

  const boardKey = `${state.activeProjectId || ""}:${swarmBoardMemberFilter}:${Number(state.swarm?.head || 0)}:${Number(state.swarm?.counts?.total || 0)}:${Number(state.swarm?.counts?.working || 0)}:${Number(state.swarm?.counts?.waiting || 0)}:${Number(state.swarm?.counts?.killed || 0)}:${String(state.swarm?.unsupportedReason || "")}:${String(state.swarm?.title || "")}`;
  if (!opts.force && lastLoadedProjectBoardKey === boardKey && msgBox.childElementCount > 0) {
    return;
  }
  if (msgBox.childElementCount === 0) {
    const loading = document.createElement("li");
    loading.className = "muted";
    loading.textContent = "Loading Swarm board & roster…";
    msgBox.replaceChildren(loading);
  }
  try {
    const params = new URLSearchParams({ limit: "150" });
    if (swarmBoardMemberFilter) params.set("member", swarmBoardMemberFilter);
    const data = await api(`/api/swarm/board?${params.toString()}`, undefined, { timeoutMs: 30000 });
    if (dlg && !dlg.open && !opts.force) return;
    if (dlg) clearDialogAlert(dlg);
    lastLoadedProjectBoardKey = `${state.activeProjectId || ""}:${swarmBoardMemberFilter}:${Number(data?.head || state.swarm?.head || 0)}:${Number(data?.counts?.total || 0)}:${Number(data?.counts?.working || 0)}:${Number(data?.counts?.waiting || 0)}:${Number(data?.counts?.killed || 0)}:${String(data?.unsupportedReason || "")}:${String(data?.title || state.swarm?.title || "")}`;

    const wCount = Number(data?.counts?.working || 0);
    const wtCount = Number(data?.counts?.waiting || 0);
    const kCount = Number(data?.counts?.killed || 0);
    const titleLabel = data?.title || "Swarm Board";
    sumEl.textContent = data?.active
      ? `${titleLabel} • Head #${Number(data?.head || 0)} • ${wCount} working • ${wtCount} waiting${kCount > 0 ? ` • ${kCount} killed` : ""}`
      : (data?.unsupportedReason ? `Swarm disabled (${data.unsupportedReason})` : "No active Swarm yet");

    const members = Array.isArray(data?.members) ? data.members : [];
    const statusOrder = { working: 0, waiting: 1, killed: 3 };
    const sortedMembers = [...members].sort(
      (a, b) => (statusOrder[a.status] ?? 2) - (statusOrder[b.status] ?? 2)
    );
    const activeMembers = sortedMembers.filter((m) => m.status !== "killed");
    const killedMembers = sortedMembers.filter((m) => m.status === "killed");
    const showingKilled = showKilledSwarmRoster || killedMembers.some((m) => m.name === swarmBoardMemberFilter);

    const rosterSig = JSON.stringify({
      filter: swarmBoardMemberFilter,
      showKilled: showingKilled,
      members: sortedMembers.map((m) => [m.name, m.status, m.model, m.conversation_id])
    });
    if (rosterEl.dataset.rosterSig !== rosterSig || opts.force) {
      rosterEl.dataset.rosterSig = rosterSig;
      rosterEl.replaceChildren();
      const btnAll = document.createElement("button");
      btnAll.type = "button";
      btnAll.className = swarmBoardMemberFilter === "" ? "primary small" : "small";
      btnAll.setAttribute("aria-pressed", String(swarmBoardMemberFilter === ""));
      btnAll.textContent = `All (${members.length})`;
      btnAll.addEventListener("click", () => {
        swarmBoardMemberFilter = "";
        loadProjectSwarmBoard({ force: true, scrollToBottom: true }).catch(() => {});
      });
      rosterEl.appendChild(btnAll);

      const visibleMembers = showingKilled ? [...activeMembers, ...killedMembers] : activeMembers;
      for (const m of visibleMembers) {
        const isSelected = swarmBoardMemberFilter === m.name;
        const st = m.status || "waiting";
        const chip = document.createElement("div");
        chip.className = `sb-chip${isSelected ? " active" : ""}${st === "killed" ? " is-killed" : ""}`;
        chip.title = `@${m.name} (${st}${m.model ? ` · ${m.model}` : ""})`;

        const filterBtn = document.createElement("button");
        filterBtn.type = "button";
        filterBtn.className = "sb-chip-btn";
        filterBtn.setAttribute("aria-pressed", String(isSelected));
        const dot = document.createElement("span");
        dot.className = `sb-dot ${st === "working" ? "working" : st === "killed" ? "killed" : "waiting"}`;
        dot.setAttribute("aria-hidden", "true");
        dot.textContent = st === "working" ? "●" : st === "killed" ? "×" : "◐";
        filterBtn.append(dot, document.createTextNode(`@${m.name}`));
        filterBtn.addEventListener("click", () => {
          swarmBoardMemberFilter = swarmBoardMemberFilter === m.name ? "" : m.name;
          loadProjectSwarmBoard({ force: true, scrollToBottom: true }).catch(() => {});
        });
        chip.appendChild(filterBtn);

        if (m.conversation_id) {
          const chatBtn = document.createElement("button");
          chatBtn.type = "button";
          chatBtn.className = "sb-chip-chat";
          chatBtn.setAttribute("aria-label", `Open chat for @${m.name}`);
          chatBtn.title = `Open chat for @${m.name}`;
          chatBtn.textContent = "↗";
          chatBtn.addEventListener("click", () => openConversationInHost(m.conversation_id, `@${m.name}`));
          chip.appendChild(chatBtn);
        }
        rosterEl.appendChild(chip);
      }

      if (killedMembers.length > 0) {
        const toggleKilledBtn = document.createElement("button");
        toggleKilledBtn.type = "button";
        toggleKilledBtn.className = "small";
        toggleKilledBtn.setAttribute("aria-pressed", String(showingKilled));
        toggleKilledBtn.textContent = showingKilled ? "Hide killed" : `Show killed (${killedMembers.length})`;
        toggleKilledBtn.addEventListener("click", () => {
          showKilledSwarmRoster = !showingKilled;
          if (!showKilledSwarmRoster && killedMembers.some((m) => m.name === swarmBoardMemberFilter)) {
            swarmBoardMemberFilter = "";
          }
          loadProjectSwarmBoard({ force: true, scrollToBottom: false }).catch(() => {});
        });
        rosterEl.appendChild(toggleKilledBtn);
      }
    }

    const msgs = Array.isArray(data?.messages) ? data.messages : [];
    const nextMsgSig = JSON.stringify({
      unsupported: data?.unsupportedReason || "",
      active: Boolean(data?.active),
      filter: swarmBoardMemberFilter,
      msgs: msgs.map((m) => [m.seq, m.agent, m.time, m.text])
    });
    if (!opts.force && nextMsgSig === lastRenderedSwarmBoardMsgSig && msgBox.childElementCount > 0) {
      return;
    }
    if (!opts.force && hasSelectionInside(msgBox)) {
      return;
    }

    const prevScrollTop = msgBox.scrollTop;
    const wasNearBottom = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight < 24;
    lastRenderedSwarmBoardMsgSig = nextMsgSig;
    msgBox.replaceChildren();
    if (data?.unsupportedReason) {
      const note = document.createElement("li");
      note.className = "muted";
      note.textContent = `Swarm board unavailable (${data.unsupportedReason}).`;
      msgBox.appendChild(note);
      return;
    }
    if (!data?.active && msgs.length === 0) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "No active Swarm yet for this project. Run a Suggested task or open Coordinator chat to start one.";
      msgBox.appendChild(empty);
      return;
    }
    if (msgs.length === 0) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = swarmBoardMemberFilter
        ? `No board messages matching @${swarmBoardMemberFilter}.`
        : "No Swarm board messages recorded yet.";
      msgBox.appendChild(empty);
      return;
    }
    for (const msg of msgs) {
      const item = document.createElement("li");
      item.className = "td-board-msg sb-msg";
      const hdr = document.createElement("div");
      hdr.className = "muted mono";
      hdr.appendChild(document.createTextNode(`#${msg.seq} • ${msg.agent || "member"}`));
      if (msg.time) {
        hdr.appendChild(document.createTextNode(" • "));
        hdr.appendChild(formatTimestampEl(msg.time));
      }
      const txt = document.createElement("div");
      txt.className = "pre-wrap break-anywhere mt-xs";
      txt.textContent = String(msg.text || "");
      item.append(hdr, txt);
      msgBox.appendChild(item);
    }
    if (opts.scrollToBottom || wasNearBottom) {
      msgBox.scrollTop = msgBox.scrollHeight;
    } else {
      msgBox.scrollTop = prevScrollTop;
    }
  } catch (err) {
    if (dlg && dlg.open) {
      setDialogAlert(dlg, `Could not load Swarm board: ${err.message || "error"}`, "error");
    }
    if (msgBox.childElementCount === 0) {
      const errItem = document.createElement("li");
      errItem.className = "muted";
      errItem.textContent = `Could not load Swarm board: ${err.message || "error"}`;
      msgBox.replaceChildren(errItem);
    }
  }
}

function openSwarmBoardModal() {
  if (!state.initialized || !state.config) return;
  lastLoadedProjectBoardKey = "";
  lastRenderedSwarmBoardMsgSig = "";
  openDialog("dlg-swarm-board");
  loadProjectSwarmBoard({ force: true, scrollToBottom: true }).catch(() => {});
}

function computeSwarmStatusPill(st) {
  const sw = st?.swarm;
  const pd = Array.isArray(st?.dispatches)
    ? st.dispatches.length
    : (Array.isArray(sw?.pendingDispatches)
        ? sw.pendingDispatches.length
        : Number(sw?.pendingDispatches || 0));
  if (!st?.initialized || !st?.config || !sw) {
    return { hidden: true, className: "badge swarm-pill-btn", text: "" };
  }
  if (sw.unsupportedReason === "remote_swarm") {
    return { hidden: false, className: "badge warn swarm-pill-btn", text: "Swarm: remote (readonly)" };
  }
  const w = Number(sw.counts?.working || 0);
  const wt = Number(sw.counts?.waiting || 0);
  if (w > 0 || wt > 0 || pd > 0) {
    const parts = [];
    if (w > 0) parts.push(`${w} working`);
    if (wt > 0) parts.push(`${wt} waiting`);
    if (pd > 0) parts.push(`${pd} dispatching`);
    return {
      hidden: false,
      className: `badge ${w > 0 ? "ok " : pd > 0 ? "warn " : ""}swarm-pill-btn`,
      text: `Swarm: ${parts.join(" • ")}`
    };
  }
  return { hidden: true, className: "badge swarm-pill-btn", text: "" };
}

function renderTabById(tabId) {
  if (!state.initialized || !state.config) return;
  const cfg = state.config;
  const threads = state.threads || [];
  const panelMap = {
    "tab-overview": "panel-overview",
    "tab-threads": "panel-threads",
    "tab-library": "panel-library",
    "tab-memory": "panel-memory",
    "tab-prs": "panel-prs",
    "tab-settings": "panel-settings"
  };
  const panelEl = document.getElementById(panelMap[tabId] || "");
  const focusSnap = captureFocusSnapshot(panelEl);

  if (tabId === "tab-overview") {
    renderOverview(cfg, threads);
  } else if (tabId === "tab-threads") {
    renderThreads(threads);
  } else if (tabId === "tab-library") {
    renderLibrary(state.library);
  } else if (tabId === "tab-memory") {
    renderMemory(state.memory, cfg);
  } else if (tabId === "tab-prs") {
    renderPrs(state.repositories || [], state.pullRequests || []);
  } else if (tabId === "tab-settings") {
    renderSettings(cfg, state.routines || [], state.snapshots || [], state.diagnostics || null);
  }

  dirtyTabs.delete(tabId);
  restoreFocusSnapshot(panelEl, focusSnap);
  syncWorkingTimer();
}

function renderAll() {
  try {
    const initialLoadingEl = document.getElementById("initial-loading");
    if (initialLoadingEl) {
      initialLoadingEl.hidden = true;
      initialLoadingEl.removeAttribute("aria-busy");
    }

    const switcher = document.getElementById("project-switcher");
    if (switcher) {
      const showArchived = Boolean(document.getElementById("chk-show-archived")?.checked);
      const projects = state.projects || [];
      const visibleProjects = projects.filter(
        (p) => showArchived || p.status !== "archived" || p.projectId === state.activeProjectId
      );
      const optionsSpec = [];
      let desiredVal = "";
      if (visibleProjects.length === 0) {
        optionsSpec.push({
          value: "",
          label: projects.length > 0 ? "Only archived projects (enable in Settings)" : "No projects yet"
        });
      } else {
        const sorted = [...visibleProjects].sort(
          (a, b) =>
            Number(Boolean(b.starred)) - Number(Boolean(a.starred)) ||
            String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
        );
        for (const p of sorted) {
          const statusNote = p.status !== "active" ? ` (${p.status})` : "";
          const missingNote = p.workspaceExists === false ? " [Missing workspace]" : "";
          optionsSpec.push({
            value: p.projectId,
            label: `${p.starred ? "★ " : ""}${p.name}${statusNote}${missingNote}`
          });
        }
        desiredVal = sorted.some((p) => p.projectId === state.activeProjectId)
          ? state.activeProjectId
          : sorted[0].projectId;
      }
      syncSelectOptions(switcher, optionsSpec, desiredVal);
    }

    const badge = document.getElementById("status-badge");
    const swarmPill = document.getElementById("swarm-status-pill");
    const btnSwarmBoard = document.getElementById("btn-open-swarm-board");
    const btnOverflowSwarm = document.getElementById("btn-overflow-swarm");
    const btnOverflowChat = document.getElementById("btn-overflow-open-chat");
    const btnPause = document.getElementById("btn-pause-resume");
    const btnStar = document.getElementById("btn-star");
    const btnOpenCoord = document.getElementById("btn-open-coordinator");
    const btnRollover = document.getElementById("btn-rollover-coordinator");

    if (!state.initialized || !state.config) {
      if (badge) {
        badge.textContent = "No Project";
        badge.className = "badge";
      }
      if (swarmPill) {
        swarmPill.hidden = true;
        swarmPill.disabled = true;
      }
      if (btnSwarmBoard) btnSwarmBoard.disabled = true;
      if (btnOverflowSwarm) btnOverflowSwarm.disabled = true;
      if (btnOverflowChat) btnOverflowChat.disabled = true;
      if (btnPause) btnPause.disabled = true;
      if (btnStar) {
        btnStar.disabled = true;
        btnStar.setAttribute("aria-pressed", "false");
        btnStar.setAttribute("aria-label", "Star project");
        setButtonContent(btnStar, "☆", "");
      }
      if (btnOpenCoord) btnOpenCoord.disabled = true;
      if (btnRollover) btnRollover.disabled = true;
      renderEmptyWelcomeCard();
      updateDocumentTitle();
      syncWorkingTimer();
      return;
    }

    const cfg = state.config;
    if (lastActiveProjectId !== cfg.projectId) {
      lastActiveProjectId = cfg.projectId;
      if (lastCoordinatorAttempt && lastCoordinatorAttempt.projectId !== cfg.projectId) {
        lastCoordinatorAttempt = null;
      }
      draftGoalText = null;
      selectedSuggestedIds.clear();
      swarmBoardMemberFilter = "";
      showKilledSwarmRoster = false;
      acctMemDetailsTouched = false;
      lastLoadedProjectBoardKey = "";
      lastRenderedSwarmBoardMsgSig = "";
      worktreeInspectedStatus.clear();
      resetAllEditorSyncState();
    }
    const welcomeEl = document.getElementById("overview-welcome-card");
    const dashEl = document.getElementById("overview-dashboard");
    if (welcomeEl) welcomeEl.hidden = true;
    if (dashEl) dashEl.hidden = false;

    if (btnPause) {
      btnPause.disabled = false;
      if (cfg.status === "archived") {
        setButtonContent(btnPause, "↺", "Unarchive");
      } else {
        btnPause.textContent = cfg.status === "active" ? "Pause" : "Resume";
      }
    }
    if (btnStar) {
      const isStarred = Boolean(cfg.starred);
      btnStar.disabled = false;
      btnStar.setAttribute("aria-pressed", String(isStarred));
      btnStar.setAttribute("aria-label", isStarred ? "Unstar project" : "Star project");
      setButtonContent(btnStar, isStarred ? "★" : "☆", "");
    }
    if (btnOpenCoord) {
      btnOpenCoord.disabled = false;
      btnOpenCoord.textContent = cfg.coordinatorConversationId ? "Open Chat" : "Start Coordinator";
      btnOpenCoord.title = cfg.coordinatorConversationId
        ? "Open bound Coordinator chat"
        : "Start and open a live Coordinator session";
    }
    if (btnSwarmBoard) btnSwarmBoard.disabled = false;
    if (btnOverflowSwarm) btnOverflowSwarm.disabled = false;
    if (btnOverflowChat) {
      btnOverflowChat.disabled = false;
      btnOverflowChat.textContent = cfg.coordinatorConversationId ? "Open Chat" : "Start Coordinator";
    }
    if (btnRollover) btnRollover.disabled = false;
    if (swarmPill) {
      const pillState = computeSwarmStatusPill(state);
      swarmPill.hidden = pillState.hidden;
      swarmPill.disabled = false;
      swarmPill.className = pillState.className;
      swarmPill.textContent = pillState.text;
      if (btnOverflowSwarm) {
        btnOverflowSwarm.textContent = !pillState.hidden && pillState.text ? pillState.text : "Swarm Board";
      }
    }
    if (badge) {
      const statusLabel = cfg.status ? cfg.status.charAt(0).toUpperCase() + cfg.status.slice(1) : "Active";
      badge.textContent = statusLabel;
      badge.className = `badge ${cfg.status === "active" ? "ok" : cfg.status === "paused" ? "warn" : "err"}`;
    }

    const threads = state.threads || [];
    const activeThreads = threads.filter((t) => t.ui_bucket !== "resolved");
    const cntThreads = document.getElementById("cnt-threads");
    const cntLibrary = document.getElementById("cnt-library");
    const cntPrs = document.getElementById("cnt-prs");
    if (cntThreads) cntThreads.textContent = `(${activeThreads.length})`;
    if (cntLibrary) cntLibrary.textContent = `(${(state.library?.items || []).length})`;
    if (cntPrs) cntPrs.textContent = `(${(state.pullRequests || []).length})`;

    for (const tid of ALL_TAB_IDS) {
      dirtyTabs.add(tid);
    }
    renderTabById(getActiveTabId());
    updateDocumentTitle();

    const detailDlg = document.getElementById("dlg-thread-detail");
    if (detailDlg && detailDlg.open && inspectedThreadId) {
      const refreshedThread = threads.find((t) => t.thread_id === inspectedThreadId);
      if (refreshedThread) populateThreadDetailModal(refreshedThread, { isLiveRefresh: true });
    }
    const swarmBoardDlg = document.getElementById("dlg-swarm-board");
    if (swarmBoardDlg && swarmBoardDlg.open) {
      loadProjectSwarmBoard({ force: false }).catch(() => {});
    }
    syncWorkingTimer();
  } catch (err) {
    console.error("renderAll error:", err);
  }
}

function syncGoalSaveVisibility() {
  const goalInp = document.getElementById("ov-goal-input");
  const saveBtn = document.getElementById("btn-save-inline-goal");
  if (!goalInp || !saveBtn) return;
  const savedGoal = (state.config?.goal || "").trim();
  const isDirty = goalInp.value.trim() !== savedGoal;
  saveBtn.hidden = !(document.activeElement === goalInp || isDirty);
}

function renderOverview(cfg, threads) {
  const acc = document.getElementById("overview-buckets-accordion");
  const activeReplyTid =
    document.activeElement && acc.contains(document.activeElement)
      ? document.activeElement.getAttribute("data-reply-tid") || ""
      : "";
  const activeSelStart = activeReplyTid ? document.activeElement.selectionStart : null;
  const activeSelEnd = activeReplyTid ? document.activeElement.selectionEnd : null;

  const bannersHost = document.getElementById("overview-banners");
  bannersHost.replaceChildren();
  if (cfg.status === "paused") {
    const banner = document.createElement("div");
    banner.className = "callout-note row-between mb-md";
    const msg = document.createElement("span");
    msg.textContent = "Project is PAUSED. New turns, scheduled routines, and PR Auto-Fix watchers are frozen.";
    const bRes = document.createElement("button");
    bRes.type = "button";
    bRes.id = "btn-banner-resume";
    bRes.className = "primary small";
    setButtonContent(bRes, "▶", "Resume Project");
    bRes.addEventListener("click", () => withButtonBusy(bRes, async () => {
      try {
        await api("/api/projects/lifecycle", { status: "active" });
        showToast("Project resumed");
        await refreshState();
      } catch (err) { showToast(err.message, true); }
    }));
    banner.append(msg, bRes);
    bannersHost.appendChild(banner);
  } else if (cfg.status === "archived") {
    const banner = document.createElement("div");
    banner.className = "callout-note err row-between mb-md";
    const msg = document.createElement("span");
    msg.textContent = "Project is ARCHIVED. Background workers and hooks are halted.";
    const bUnarch = document.createElement("button");
    bUnarch.type = "button";
    bUnarch.id = "btn-banner-unarchive";
    bUnarch.className = "primary small";
    setButtonContent(bUnarch, "↺", "Unarchive Project");
    bUnarch.addEventListener("click", () => withButtonBusy(bUnarch, async () => {
      try {
        await api("/api/projects/lifecycle", { status: "active" });
        showToast("Project unarchived");
        await refreshState();
      } catch (err) { showToast(err.message, true); }
    }));
    banner.append(msg, bUnarch);
    bannersHost.appendChild(banner);
  } else if (cfg.status === "active" && !cfg.coordinatorConversationId) {
    const hasErr = Boolean(
      lastCoordinatorAttempt &&
      lastCoordinatorAttempt.projectId === cfg.projectId &&
      lastCoordinatorAttempt.error
    );
    const banner = document.createElement("div");
    banner.className = `callout-note${hasErr ? " err" : ""} row-between mb-md`;
    const msg = document.createElement("span");
    msg.textContent = hasErr
      ? `No live Coordinator session is bound to this project yet. (${lastCoordinatorAttempt.error})`
      : "No live Coordinator session is bound to this project yet.";
    const bStart = document.createElement("button");
    bStart.type = "button";
    bStart.id = "btn-banner-start-coordinator";
    bStart.className = "primary small";
    bStart.textContent = "Start Coordinator";
    bStart.addEventListener("click", () => withButtonBusy(bStart, openCoordinatorChat));
    banner.append(msg, bStart);
    bannersHost.appendChild(banner);
  }

  document.getElementById("ov-project-name").textContent = cfg.name;
  const wsPathEl = document.getElementById("ov-ws-path");
  if (wsPathEl) {
    wsPathEl.textContent = state.workspacePath || "";
    wsPathEl.title = state.workspacePath || "";
  }
  const goalInput = document.getElementById("ov-goal-input");
  if (goalInput && document.activeElement !== goalInput && draftGoalText === null) {
    goalInput.value = cfg.goal || "";
  }
  syncGoalSaveVisibility();

  const ctxGrid = document.getElementById("overview-context-grid");
  ctxGrid.replaceChildren();
  const addContextCard = (tabId, kickerTxt, mainTxt, subTxt) => {
    const cardBtn = document.createElement("button");
    cardBtn.type = "button";
    cardBtn.className = "context-card";
    cardBtn.setAttribute("data-focus-key", `ctx-card-${tabId}`);
    cardBtn.title = `${kickerTxt}: ${mainTxt} — ${subTxt}`;
    const kicker = document.createElement("span");
    kicker.className = "context-card-kicker";
    const kLabel = document.createElement("span");
    kLabel.textContent = kickerTxt;
    const kArrow = document.createElement("span");
    kArrow.setAttribute("aria-hidden", "true");
    kArrow.textContent = "↗";
    kicker.append(kLabel, kArrow);

    const main = document.createElement("span");
    main.className = "context-card-main";
    main.textContent = mainTxt;

    const sub = document.createElement("span");
    sub.className = "context-card-sub";
    sub.textContent = subTxt;

    cardBtn.append(kicker, main, sub);
    cardBtn.addEventListener("click", () => {
      const tabEl = document.getElementById(tabId);
      if (tabEl) selectTab(tabEl);
    });
    ctxGrid.appendChild(cardBtn);
  };

  const hasRules = Boolean((cfg.instructions || "").trim());
  const topicCount = (state.memory?.topics || []).length;
  const memLines = state.memory?.lineCount || 0;
  addContextCard(
    "tab-memory",
    "Memory",
    !hasRules && topicCount === 0
      ? "Not set up"
      : `${hasRules ? "Rules" : "No rules"} · ${topicCount} ${topicCount === 1 ? "topic" : "topics"}`,
    !hasRules && topicCount === 0
      ? "Add standing rules & persistent project notes"
      : `${memLines}/${cfg.memory.maxIndexLines} index lines loaded into every chat`
  );

  const lib = state.library || {};
  const libCount = (lib.items || []).length;
  const totalTokens = Number(lib.totalTokens || 0);
  addContextCard(
    "tab-library",
    "Library",
    libCount === 0
      ? "0 files"
      : `${libCount} ${libCount === 1 ? "file" : "files"} (${totalTokens.toLocaleString()} tok)`,
    libCount === 0
      ? "Drop docs, specs, or PDFs to ground chats"
      : (lib.mode === "pinned" ? "Auto-included directly in every chat" : "Indexed for semantic + keyword search")
  );

  const repos = state.repositories || [];
  const repoCount = repos.length;
  const openPrsCount = (state.pullRequests || []).filter((pr) => {
    const th = threads.find((x) => x.thread_id === pr.thread_id);
    return !th || th.ui_bucket !== "resolved";
  }).length;
  addContextCard(
    "tab-prs",
    "Repos & PRs",
    repoCount === 0
      ? "No repo linked"
      : (openPrsCount > 0
          ? `${openPrsCount} open ${openPrsCount === 1 ? "PR" : "PRs"}`
          : `${repoCount} ${repoCount === 1 ? "repo" : "repos"} · 0 PRs`),
    repoCount === 0
      ? "Link a repo for isolated branches & CI checks"
      : `${repos.map((r) => r.name).join(", ")} • Auto-watches PR checks`
  );

  const headerEl = document.getElementById("overview-buckets-header");
  const nodes = [headerEl];
  const bucketSpecs = [
    ["waiting_on_you", "Needs Your Input", "Blocked on a question or failed run", "warn", true],
    ["ready_for_review", "Ready for Review", "Finished work ready to check", "ok", true],
    ["working", "In Progress", "Running now", "ok", true],
    ["landing", "Ready to Merge", "Approved with passing checks", "ok", true],
    ["suggested", "Suggested Tasks", "Optional tasks ready to run", "", true],
    ["paused", "Paused", "Frozen while project is paused", "warn", true],
    ["idle", "Idle", "Inactive threads", "", false],
    ["resolved", "Completed", "Finished history", "", false]
  ];

  const prs = state.pullRequests || [];
  let renderedBucketCount = 0;

  for (const [bucketKey, bucketLabel, bucketHint, badgeTone, defaultOpen] of bucketSpecs) {
    const bThreads = threads.filter((t) => t.ui_bucket === bucketKey);
    if (bThreads.length === 0) continue;
    renderedBucketCount++;

    const details = document.createElement("details");
    details.className = "bucket-group";
    details.open = bucketOpenMap.has(bucketKey) ? bucketOpenMap.get(bucketKey) : defaultOpen;
    details.addEventListener("toggle", () => {
      bucketOpenMap.set(bucketKey, details.open);
    });

    const summary = document.createElement("summary");
    const sumLeft = document.createElement("span");
    sumLeft.className = "bucket-summary-left";
    const sumLabel = document.createElement("span");
    sumLabel.className = "bucket-summary-label";
    sumLabel.textContent = bucketLabel;
    const sumBadge = document.createElement("span");
    sumBadge.className = badgeTone ? `badge ${badgeTone}` : "badge";
    sumBadge.textContent = String(bThreads.length);
    sumLeft.append(sumLabel, sumBadge);
    const sumHint = document.createElement("span");
    sumHint.className = "bucket-summary-hint muted text-xs";
    sumHint.textContent = bucketHint;
    summary.append(sumLeft, sumHint);
    details.appendChild(summary);

    const body = document.createElement("div");
    body.className = "bucket-body";

    if (bucketKey === "suggested") {
      const toolbar = document.createElement("div");
      toolbar.className = "cluster-sm mb-sm";
      const bSel = document.createElement("button");
      bSel.type = "button";
      bSel.id = "btn-ov-start-selected";
      bSel.className = "primary small";
      setButtonContent(bSel, "▶", "Run Selected");
      bSel.addEventListener("click", () => withButtonBusy(bSel, async () => {
        if (selectedSuggestedIds.size === 0) {
          showToast("Select one or more suggested tasks first", true);
          return;
        }
        try {
          await startSuggestedBatchFromUi({
            mode: "selected",
            threadIds: Array.from(selectedSuggestedIds)
          });
        } catch (err) { showToast(err.message, true); }
      }));
      const bAll = document.createElement("button");
      bAll.type = "button";
      bAll.id = "btn-ov-start-all";
      bAll.className = "small";
      setButtonContent(bAll, "▶▶", "Run All");
      bAll.addEventListener("click", () => withButtonBusy(bAll, async () => {
        try {
          await startSuggestedBatchFromUi({ mode: "all" });
        } catch (err) { showToast(err.message, true); }
      }));
      toolbar.append(bSel, bAll);
      body.appendChild(toolbar);
    }

    const bucketList = document.createElement("ul");
    bucketList.className = "list-reset";

    const repoById = new Map((state.repositories || []).map((r) => [r.repo_id, r.name]));
    for (const t of bThreads) {
      const row = document.createElement("li");
      row.className = String(t.thread_id || "").startsWith("swarm-") ? "thread-item swarm-helper" : "thread-item";
      const top = document.createElement("div");
      top.className = "row-between";

      const titleWrap = document.createElement("div");
      titleWrap.className = "cluster-sm cluster-nowrap flex-1 min-w-0";
      if (bucketKey === "suggested") {
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.id = `sel-sug-${t.thread_id}`;
        chk.checked = selectedSuggestedIds.has(t.thread_id);
        chk.addEventListener("change", () => {
          if (chk.checked) selectedSuggestedIds.add(t.thread_id);
          else selectedSuggestedIds.delete(t.thread_id);
        });
        const lbl = document.createElement("label");
        lbl.htmlFor = chk.id;
        lbl.className = "min-w-0";
        const strong = document.createElement("strong");
        strong.className = "line-clamp-2";
        strong.textContent = t.title;
        lbl.appendChild(strong);
        titleWrap.append(chk, lbl);
      } else {
        if (bucketKey === "working") {
          const dot = document.createElement("span");
          dot.className = "live-dot";
          dot.setAttribute("aria-hidden", "true");
          titleWrap.appendChild(dot);
        }
        const strong = document.createElement("strong");
        strong.className = "line-clamp-2";
        strong.textContent = t.title;
        titleWrap.appendChild(strong);
      }

      const badgeGroup = document.createElement("div");
      badgeGroup.className = "cluster-sm";
      appendThreadCardBadges(badgeGroup, t, { bucketKey, prs });

      top.append(titleWrap, badgeGroup);
      row.appendChild(top);
      row.appendChild(buildThreadSubtitleEl(t, { repoById }));

      const boardPreview = formatBoardPreviewText(t);
      if (boardPreview) {
        const boardSnippet = document.createElement("div");
        boardSnippet.className = "muted mono text-xs mt-xs line-clamp-2 break-anywhere";
        boardSnippet.textContent = boardPreview;
        row.appendChild(boardSnippet);
      }

      if (bucketKey === "waiting_on_you") {
        const descText = t.description || t.last_summary || "";
        if (descText) {
          const desc = document.createElement("div");
          desc.className = "muted mt-xs line-clamp-3 break-anywhere";
          desc.textContent = descText;
          row.appendChild(desc);
        }
        const isRunError = Boolean(t.blocking_is_error);
        if (t.blocking_question) {
          const callout = document.createElement("div");
          callout.className = `callout-note${isRunError ? " err" : ""}`;
          callout.textContent = t.blocking_question;
          row.appendChild(callout);
        }

        if (isRunError) {
          const errActions = document.createElement("div");
          errActions.className = "cluster-sm mt-sm";
          const btnRetry = document.createElement("button");
          btnRetry.type = "button";
          btnRetry.className = "primary small";
          btnRetry.setAttribute("data-focus-key", `ov-retry-${t.thread_id}`);
          btnRetry.setAttribute("aria-label", `Retry ${t.title}`);
          setButtonContent(btnRetry, "↻", "Retry");
          btnRetry.addEventListener("click", () => withButtonBusy(btnRetry, async () => {
            try {
              await startSuggestedThreadFromUi(t, { isRetry: true });
            } catch (err) { showToast(err.message, true); }
          }));
          const btnDismiss = document.createElement("button");
          btnDismiss.type = "button";
          btnDismiss.className = "small";
          btnDismiss.setAttribute("data-focus-key", `ov-dismiss-err-${t.thread_id}`);
          btnDismiss.setAttribute("aria-label", `Dismiss ${t.title}`);
          btnDismiss.textContent = "Dismiss";
          btnDismiss.addEventListener("click", () => {
            openConfirmDialog({
              title: "Dismiss Thread",
              message: `Dismiss failed task "${t.title}"? This removes it from your active queue.`,
              confirmLabel: "Dismiss",
              onConfirm: async () => {
                await api("/api/threads/action", { action: "dismiss", threadId: t.thread_id });
                showToast(`Dismissed "${t.title}"`);
                await refreshState();
              }
            });
          });
          const btnDet = document.createElement("button");
          btnDet.type = "button";
          btnDet.className = "small";
          btnDet.setAttribute("data-focus-key", `ov-det-err-${t.thread_id}`);
          btnDet.setAttribute("aria-label", `Details for ${t.title}`);
          btnDet.textContent = "Details";
          btnDet.addEventListener("click", () => openThreadDetailDialog(t));
          errActions.append(btnRetry, btnDismiss, btnDet);
          if (t.conversation_id) {
            const btnOpen = document.createElement("button");
            btnOpen.type = "button";
            btnOpen.className = "small";
            btnOpen.setAttribute("data-focus-key", `ov-chat-err-${t.thread_id}`);
            btnOpen.setAttribute("aria-label", `Open chat for ${t.title}`);
            setButtonContent(btnOpen, "↗", "Open Chat");
            btnOpen.addEventListener("click", () => openConversationInHost(t.conversation_id, t.title));
            errActions.appendChild(btnOpen);
          }
          appendSwarmWorkerActionButtons(errActions, t);
          row.appendChild(errActions);
        } else {
          const replyRow = document.createElement("div");
          replyRow.className = "cluster-sm mt-sm";
          const inp = document.createElement("input");
          inp.type = "text";
          inp.className = "flex-grow-min";
          inp.setAttribute("data-reply-tid", t.thread_id);
          inp.placeholder = "Type answer or approval note...";
          inp.setAttribute("aria-label", `Reply to ${t.title}`);
          inp.value = draftReplies.get(t.thread_id) || "";
          inp.addEventListener("input", () => draftReplies.set(t.thread_id, inp.value));

          const btnReply = document.createElement("button");
          btnReply.type = "button";
          btnReply.className = "primary small";
          btnReply.setAttribute("data-focus-key", `ov-reply-${t.thread_id}`);
          btnReply.setAttribute("aria-label", `Send reply to ${t.title}`);
          btnReply.textContent = "Reply";
          const doSendReply = () => withButtonBusy(btnReply, async () => {
            if (!inp.value.trim()) { inp.focus(); return; }
            try { await sendThreadReplyOrSteer(t, inp.value.trim()); } catch (err) { showToast(err.message, true); }
          });
          inp.addEventListener("keydown", (e) => {
            if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            if (!inp.value.trim()) return;
            doSendReply();
          });
          btnReply.addEventListener("click", doSendReply);

          const btnApprove = document.createElement("button");
          btnApprove.type = "button";
          btnApprove.className = "small";
          btnApprove.setAttribute("data-focus-key", `ov-approve-${t.thread_id}`);
          btnApprove.setAttribute("aria-label", `Approve ${t.title}`);
          setButtonContent(btnApprove, "✓", "Approve");
          btnApprove.addEventListener("click", () => withButtonBusy(btnApprove, async () => {
            try { await sendThreadReplyOrSteer(t, "Approved. Please proceed."); } catch (err) { showToast(err.message, true); }
          }));

          const btnDet = document.createElement("button");
          btnDet.type = "button";
          btnDet.className = "small";
          btnDet.setAttribute("data-focus-key", `ov-det-wait-${t.thread_id}`);
          btnDet.setAttribute("aria-label", `Details for ${t.title}`);
          btnDet.textContent = "Details";
          btnDet.addEventListener("click", () => openThreadDetailDialog(t));

          replyRow.append(inp, btnReply, btnApprove, btnDet);
          if (t.conversation_id) {
            const btnOpen = document.createElement("button");
            btnOpen.type = "button";
            btnOpen.className = "small";
            btnOpen.setAttribute("data-focus-key", `ov-chat-wait-${t.thread_id}`);
            btnOpen.setAttribute("aria-label", `Open chat for ${t.title}`);
            setButtonContent(btnOpen, "↗", "Open Chat");
            btnOpen.addEventListener("click", () => openConversationInHost(t.conversation_id, t.title));
            replyRow.appendChild(btnOpen);
          }
          appendSwarmWorkerActionButtons(replyRow, t);
          row.appendChild(replyRow);
          if (activeReplyTid && activeReplyTid === t.thread_id) {
            queueMicrotask(() => {
              try {
                inp.focus();
                if (activeSelStart !== null && activeSelEnd !== null) {
                  inp.setSelectionRange(activeSelStart, activeSelEnd);
                }
              } catch {}
            });
          }
        }
      } else {
        const descText = t.last_summary || t.description || "";
        if (descText) {
          const desc = document.createElement("div");
          desc.className = "muted mt-xs line-clamp-3 break-anywhere";
          desc.textContent = descText;
          row.appendChild(desc);
        }
        const actions = document.createElement("div");
        actions.className = "cluster-sm mt-sm";
        if (bucketKey === "suggested") {
          const btnStart = document.createElement("button");
          btnStart.type = "button";
          btnStart.className = "primary small";
          btnStart.setAttribute("data-focus-key", `ov-start-${t.thread_id}`);
          btnStart.setAttribute("aria-label", `Run ${t.title}`);
          setButtonContent(btnStart, "▶", "Run");
          btnStart.addEventListener("click", () => withButtonBusy(btnStart, async () => {
            try {
              await startSuggestedThreadFromUi(t);
            } catch (err) { showToast(err.message, true); }
          }));
          const btnDismiss = document.createElement("button");
          btnDismiss.type = "button";
          btnDismiss.className = "small";
          btnDismiss.setAttribute("data-focus-key", `ov-dismiss-sug-${t.thread_id}`);
          btnDismiss.setAttribute("aria-label", `Dismiss ${t.title}`);
          btnDismiss.textContent = "Dismiss";
          btnDismiss.addEventListener("click", () => {
            openConfirmDialog({
              title: "Dismiss Suggested Task",
              message: `Dismiss suggested task "${t.title}"? This removes it from your active suggestions.`,
              confirmLabel: "Dismiss",
              onConfirm: async () => {
                await api("/api/threads/action", { action: "dismiss", threadId: t.thread_id });
                showToast(`Dismissed "${t.title}"`);
                await refreshState();
              }
            });
          });
          actions.append(btnStart, btnDismiss);
        } else if (bucketKey === "working") {
          const btnInt = document.createElement("button");
          btnInt.type = "button";
          btnInt.className = "danger small";
          btnInt.setAttribute("data-focus-key", `ov-interrupt-${t.thread_id}`);
          btnInt.setAttribute("aria-label", `Interrupt ${t.title}`);
          setButtonContent(btnInt, "⏸", "Interrupt");
          btnInt.addEventListener("click", () => {
            openConfirmDialog({
              title: "Interrupt Running Thread",
              message: `Interrupt active worker "${t.title}"? Any in-flight step will be halted.`,
              confirmLabel: "Interrupt",
              onConfirm: async () => {
                await api("/api/threads/action", { action: "interrupt", threadId: t.thread_id }, { timeoutMs: 30000 });
                showToast(`Interrupted ${t.title}`);
                await refreshState();
              }
            });
          });
          actions.appendChild(btnInt);
        }

        if (bucketKey !== "suggested") {
          const btnDet = document.createElement("button");
          btnDet.type = "button";
          btnDet.className = "small";
          btnDet.setAttribute("data-focus-key", `ov-det-${t.thread_id}`);
          btnDet.setAttribute("aria-label", `Details for ${t.title}`);
          btnDet.textContent = "Details";
          btnDet.addEventListener("click", () => openThreadDetailDialog(t));
          actions.appendChild(btnDet);
        }

        if (t.conversation_id) {
          const btnOpen = document.createElement("button");
          btnOpen.type = "button";
          btnOpen.className = "small";
          btnOpen.setAttribute("data-focus-key", `ov-chat-${t.thread_id}`);
          btnOpen.setAttribute("aria-label", `Open chat for ${t.title}`);
          setButtonContent(btnOpen, "↗", "Open Chat");
          btnOpen.addEventListener("click", () => openConversationInHost(t.conversation_id, t.title));
          actions.appendChild(btnOpen);
        }

        appendSwarmWorkerActionButtons(actions, t);

        if (bucketKey === "ready_for_review" || bucketKey === "landing" || bucketKey === "paused" || bucketKey === "idle") {
          const btnRes = document.createElement("button");
          btnRes.type = "button";
          btnRes.className = "small";
          btnRes.setAttribute("data-focus-key", `ov-resolve-${t.thread_id}`);
          btnRes.setAttribute("aria-label", `Mark ${t.title} resolved`);
          setButtonContent(btnRes, "✓", "Mark Resolved");
          btnRes.addEventListener("click", () => withButtonBusy(btnRes, async () => {
            try {
              await api("/api/threads/action", { action: "update", threadId: t.thread_id, uiBucket: "resolved" });
              await refreshState();
            } catch (err) { showToast(err.message, true); }
          }));
          actions.appendChild(btnRes);
        }
        row.appendChild(actions);
      }

      bucketList.appendChild(row);
    }

    body.appendChild(bucketList);
    details.appendChild(body);
    nodes.push(details);
  }

  if (renderedBucketCount === 0) {
    const emptyNote = document.createElement("p");
    emptyNote.className = "muted";
    emptyNote.textContent = "No tasks yet. Click + New Task to queue background work.";
    nodes.push(emptyNote);
  }
  acc.replaceChildren(...nodes);

  const ccHost = document.getElementById("overview-completed-coordinators");
  ccHost.replaceChildren();
  const completedCoords = state.completedCoordinators || [];
  if (completedCoords.length > 0) {
    const ccCard = document.createElement("div");
    ccCard.className = "card";
    const ch = document.createElement("h3");
    ch.className = "card-title mb-sm";
    ch.textContent = "Archived Coordinator Sessions";
    ccCard.appendChild(ch);
    const ccList = document.createElement("ul");
    ccList.className = "list-reset";
    for (const c of completedCoords) {
      const item = document.createElement("li");
      item.className = "muted mono mb-xs";
      item.appendChild(document.createTextNode(`${c.conversation_id} • `));
      item.appendChild(formatTimestampEl(c.archived_at));
      if (c.summary) item.appendChild(document.createTextNode(` — ${c.summary}`));
      ccList.appendChild(item);
    }
    ccCard.appendChild(ccList);
    ccHost.appendChild(ccCard);
  }
}

function renderThreads(threads) {
  const repoSelect = document.getElementById("filter-repo");
  const prevRepo = repoSelect.value || "all";
  const repos = state.repositories || [];
  const repoOptionsSpec = [
    { value: "all", label: "All Repos" },
    ...repos.map((r) => ({ value: r.repo_id, label: r.name }))
  ];
  const desiredRepo = repos.some((r) => r.repo_id === prevRepo) ? prevRepo : "all";
  syncSelectOptions(repoSelect, repoOptionsSpec, desiredRepo);

  const suggestedCount = threads.filter((t) => t.ui_bucket === "suggested").length;
  const btnStartAll = document.getElementById("btn-start-all");
  if (btnStartAll) {
    btnStartAll.hidden = suggestedCount === 0;
  }

  const bucketFilter = document.getElementById("filter-bucket").value;
  const repoFilter = repoSelect.value || "all";
  const roleFilter = document.getElementById("filter-role").value;
  const modeFilter = document.getElementById("filter-mode").value;

  const list = document.getElementById("threads-list");
  list.replaceChildren();

  const filtered = threads.filter((t) => {
    if (bucketFilter === "all") {
      if (t.ui_bucket === "resolved") return false;
    } else if (t.ui_bucket !== bucketFilter) {
      return false;
    }
    if (repoFilter !== "all" && t.repo_id !== repoFilter) return false;
    if (roleFilter !== "all" && t.role !== roleFilter) return false;
    if (modeFilter !== "all" && t.workspace_mode !== modeFilter) return false;
    return true;
  });

  if (filtered.length === 0) {
    const emptyItem = document.createElement("li");
    emptyItem.className = "muted";
    emptyItem.textContent = "No threads match the current filters.";
    list.appendChild(emptyItem);
    return;
  }

  const repoById = new Map(repos.map((r) => [r.repo_id, r.name]));
  const prs = state.pullRequests || [];
  for (const t of filtered) {
    const el = document.createElement("li");
    el.className = String(t.thread_id || "").startsWith("swarm-") ? "thread-item swarm-helper" : "thread-item";
    const head = document.createElement("div");
    head.className = "row-between";
    const title = document.createElement("strong");
    title.className = "line-clamp-2 flex-1 min-w-0";
    title.textContent = t.title;
    const badgesWrap = document.createElement("div");
    badgesWrap.className = "cluster-sm";
    appendThreadCardBadges(badgesWrap, t, { bucketKey: t.ui_bucket, prs });
    head.append(title, badgesWrap);

    const meta = buildThreadSubtitleEl(t, { repoById });
    el.append(head, meta);

    const descText = t.blocking_question || t.last_summary || t.description || "";
    if (descText) {
      const desc = document.createElement("div");
      desc.className = `muted mt-xs ${t.ui_bucket === "resolved" ? "line-clamp-2" : "line-clamp-3"} break-anywhere`;
      desc.textContent = descText;
      el.appendChild(desc);
    }

    const boardPreview = formatBoardPreviewText(t);
    if (boardPreview) {
      const bLine = document.createElement("div");
      bLine.className = "muted mono text-xs mt-xs line-clamp-2 break-anywhere";
      bLine.textContent = boardPreview;
      el.appendChild(bLine);
    }

    if (Array.isArray(t.live_telemetry) && t.live_telemetry.length > 0) {
      const lastEvt = t.live_telemetry[t.live_telemetry.length - 1];
      const tel = document.createElement("div");
      tel.className = "muted mono text-xs mt-xs line-clamp-2 break-anywhere";
      tel.textContent = `Latest activity: [${lastEvt.type}] ${lastEvt.tool || lastEvt.text || ""}`;
      el.appendChild(tel);
    }

    const bar = document.createElement("div");
    bar.className = "cluster-sm mt-sm";
    if (t.ui_bucket === "suggested") {
      const b1 = document.createElement("button");
      b1.type = "button";
      b1.className = "primary small";
      b1.setAttribute("data-focus-key", `th-start-${t.thread_id}`);
      b1.setAttribute("aria-label", `Run ${t.title}`);
      setButtonContent(b1, "▶", "Start");
      b1.addEventListener("click", () => withButtonBusy(b1, async () => {
        try {
          await startSuggestedThreadFromUi(t);
        } catch (e) { showToast(e.message, true); }
      }));
      bar.appendChild(b1);
    }
    if (t.ui_bucket === "working") {
      const bInt = document.createElement("button");
      bInt.type = "button";
      bInt.className = "danger small";
      bInt.setAttribute("data-focus-key", `th-interrupt-${t.thread_id}`);
      bInt.setAttribute("aria-label", `Interrupt ${t.title}`);
      setButtonContent(bInt, "⏸", "Interrupt");
      bInt.addEventListener("click", () => {
        openConfirmDialog({
          title: "Interrupt Running Thread",
          message: `Interrupt active worker "${t.title}"? Any in-flight step will be halted.`,
          confirmLabel: "Interrupt",
          onConfirm: async () => {
            await api("/api/threads/action", { action: "interrupt", threadId: t.thread_id }, { timeoutMs: 30000 });
            showToast(`Interrupted ${t.title}`);
            await refreshState();
          }
        });
      });
      bar.appendChild(bInt);
    }
    if (t.conversation_id) {
      const bOpen = document.createElement("button");
      bOpen.type = "button";
      bOpen.className = "small";
      bOpen.setAttribute("data-focus-key", `th-chat-${t.thread_id}`);
      bOpen.setAttribute("aria-label", `Open chat for ${t.title}`);
      setButtonContent(bOpen, "↗", "Open Thread");
      bOpen.addEventListener("click", () => openConversationInHost(t.conversation_id, t.title));
      bar.appendChild(bOpen);
    }
    const bInspect = document.createElement("button");
    bInspect.type = "button";
    bInspect.className = "small";
    bInspect.setAttribute("data-focus-key", `th-inspect-${t.thread_id}`);
    bInspect.setAttribute("aria-label", `Inspect and steer ${t.title}`);
    bInspect.textContent = "Inspect / Steer";
    bInspect.addEventListener("click", () => openThreadDetailDialog(t));
    bar.appendChild(bInspect);

    appendSwarmWorkerActionButtons(bar, t);

    if (t.ui_bucket !== "resolved" && t.ui_bucket !== "working" && t.ui_bucket !== "suggested") {
      const bRes = document.createElement("button");
      bRes.type = "button";
      bRes.className = "small";
      bRes.setAttribute("data-focus-key", `th-resolve-${t.thread_id}`);
      bRes.setAttribute("aria-label", `Mark ${t.title} resolved`);
      setButtonContent(bRes, "✓", "Mark Resolved");
      bRes.addEventListener("click", () => withButtonBusy(bRes, async () => {
        try {
          await api("/api/threads/action", { action: "update", threadId: t.thread_id, uiBucket: "resolved" });
          await refreshState();
        } catch (e) { showToast(e.message, true); }
      }));
      bar.appendChild(bRes);
    }
    el.appendChild(bar);
    list.appendChild(el);
  }
}

function renderLibrary(lib) {
  if (!lib) return;
  const modeBadge = document.getElementById("lib-mode-badge");
  modeBadge.textContent = lib.mode === "pinned" ? "Pinned Inline" : "Contextual Hybrid RAG";
  modeBadge.className = `badge ${lib.mode === "pinned" ? "ok" : "warn"}`;

  const allCount = (lib.items || []).length;
  document.getElementById("lib-stats-line").textContent =
    `${allCount} ${allCount === 1 ? "file" : "files"} • ${lib.embeddedChunkCount}/${lib.totalChunkCount} chunks indexed (${lib.activeEmbeddingModel})`;

  const prog = document.getElementById("lib-token-progress");
  const thr = Math.max(1, Number(lib.threshold || 15000));
  const tot = Math.max(0, Number(lib.totalTokens || 0));
  if (prog) {
    prog.max = thr;
    prog.value = Math.min(tot, thr);
    prog.classList.toggle("memory-meter-ok", tot < thr);
    prog.classList.toggle("memory-meter-warn", tot >= thr);
  }
  const progLbl = document.getElementById("lib-progress-label");
  if (progLbl) {
    progLbl.textContent = `Inline Pinning Budget: ${tot.toLocaleString()} / ${thr.toLocaleString()} tokens`;
  }

  const catFilter = document.getElementById("filter-lib-category")?.value || "all";
  const items = (lib.items || []).filter((item) => catFilter === "all" || item.category === catFilter);

  const list = document.getElementById("library-items-list");
  list.replaceChildren();
  if (items.length === 0) {
    const emptyItem = document.createElement("li");
    emptyItem.className = "muted";
    emptyItem.textContent = "No assets in this category yet.";
    list.appendChild(emptyItem);
    return;
  }
  for (const item of items) {
    const li = document.createElement("li");
    li.className = "lib-item row-between";
    const left = document.createElement("div");
    const titleRow = document.createElement("div");
    titleRow.className = "cluster-sm";
    const st = document.createElement("strong");
    st.textContent = item.title;
    titleRow.appendChild(st);
    if (item.pdf_mode) {
      const pdfBadge = document.createElement("span");
      pdfBadge.className = `badge ${item.pdf_mode === "visual_and_text" ? "ok" : "warn"}`;
      pdfBadge.textContent = item.pdf_mode === "visual_and_text" ? "PDF Visual+Text" : "PDF Text-Only";
      titleRow.appendChild(pdfBadge);
    }
    const sub = document.createElement("div");
    sub.className = "muted mono";
    sub.textContent = `${item.category.toUpperCase()} • ${item.rel_path} • ${item.token_count} tok • ${item.index_status}`;
    left.append(titleRow, sub);

    const btnPrev = document.createElement("button");
    btnPrev.type = "button";
    btnPrev.className = "small";
    btnPrev.setAttribute("aria-label", `Preview ${item.title}`);
    btnPrev.textContent = "Preview";
    btnPrev.addEventListener("click", () => withButtonBusy(btnPrev, async () => {
      try {
        const p = await api(`/api/library/preview?relPath=${encodeURIComponent(item.rel_path)}`);
        document.getElementById("dlg-prev-title").textContent = item.title;
        document.getElementById("dlg-prev-code").textContent = p.content;
        openDialog("dlg-preview");
      } catch (e) { showToast(e.message, true); }
    }));
    li.append(left, btnPrev);
    list.appendChild(li);
  }
}

function updateMemInstructionsHints(text) {
  const val = String(text || "");
  const len = val.length;
  const badge = document.getElementById("mem-inst-counter");
  if (badge) {
    badge.textContent = `${len.toLocaleString()} / 16,000`;
    badge.className = `badge ${len > 16000 ? "err" : len > 8000 ? "warn" : "ok"}`;
  }
  const ed = document.getElementById("mem-instructions-editor");
  if (ed) {
    ed.setAttribute("aria-invalid", len > 16000 ? "true" : "false");
  }
  const hint = document.getElementById("mem-inst-lint-hint");
  if (hint) {
    if (len > 16000) {
      hint.className = "text-xs mt-xs text-danger";
      hint.textContent = `Exceeds 16,000-char Tier-1 injection limit by ${(len - 16000).toLocaleString()} chars — save will be rejected.`;
    } else if (len > 8000) {
      hint.className = "text-xs mt-xs text-warn";
      hint.textContent = `Large instruction block (${len.toLocaleString()} / 16,000 chars) — consider moving detailed notes to MEMORY.md topic files.`;
    } else if (len > 0) {
      hint.className = "text-xs mt-xs text-muted";
      hint.textContent = `Healthy size (${len.toLocaleString()} / 16,000 chars) — injected concisely on every turn.`;
    } else {
      hint.className = "text-xs mt-xs text-muted";
      hint.textContent = "Optional standing rules (<= 16,000 chars) injected at Tier 1.";
    }
  }
}

function updateMemoryIndexMeter(lineCount, charCount, cfg) {
  const meter = document.getElementById("mem-meter");
  if (!meter) return;
  const maxLines = Math.max(1, Number(cfg?.memory?.maxIndexLines) || 200);
  const maxChars = Math.max(1, Number(cfg?.memory?.maxIndexChars) || 16000);
  const lines = Math.max(0, Number(lineCount) || 0);
  const chars = Math.max(0, Number(charCount) || 0);
  meter.textContent = `${lines}/${maxLines} lines • ${chars.toLocaleString()}/${maxChars.toLocaleString()} chars`;
  const isErr = lines > maxLines || chars > maxChars;
  const isWarn = !isErr && (lines >= maxLines * 0.85 || chars >= maxChars * 0.85);
  const toneClasses = isErr ? "err memory-meter-err" : isWarn ? "warn memory-meter-warn" : "ok memory-meter-ok";
  meter.className = `badge ${toneClasses}`;
}

function renderMemory(mem, cfg) {
  if (!mem) return;
  const memInstEl = document.getElementById("mem-instructions-editor");
  const incomingInst = String(cfg.instructions || "");
  if (!editorSync.memInstructions.dirty) {
    if (memInstEl && document.activeElement !== memInstEl && memInstEl.value !== incomingInst) {
      memInstEl.value = incomingInst;
    }
    editorSync.memInstructions.baseline = incomingInst;
    editorSync.memInstructions.remoteChanged = false;
  } else if (editorSync.memInstructions.baseline !== null && incomingInst !== editorSync.memInstructions.baseline) {
    editorSync.memInstructions.remoteChanged = true;
  }
  renderConflictBanner(
    "banner-mem-inst-conflict",
    "Standing Instructions",
    editorSync.memInstructions.dirty && editorSync.memInstructions.remoteChanged,
    () => {
      editorSync.memInstructions.dirty = false;
      editorSync.memInstructions.baseline = null;
      editorSync.memInstructions.remoteChanged = false;
      if (state.memory && state.config) renderMemory(state.memory, state.config);
    }
  );
  updateMemInstructionsHints(
    memInstEl && (editorSync.memInstructions.dirty || document.activeElement === memInstEl)
      ? memInstEl.value
      : incomingInst
  );

  const editor = document.getElementById("mem-index-editor");
  const incomingIndex = String(mem.indexContent || "");
  if (!editorSync.memIndex.dirty) {
    if (editor && document.activeElement !== editor && editor.value !== incomingIndex) {
      editor.value = incomingIndex;
    }
    editorSync.memIndex.baseline = incomingIndex;
    editorSync.memIndex.remoteChanged = false;
  } else if (editorSync.memIndex.baseline !== null && incomingIndex !== editorSync.memIndex.baseline) {
    editorSync.memIndex.remoteChanged = true;
  }
  renderConflictBanner(
    "banner-mem-index-conflict",
    "MEMORY.md",
    editorSync.memIndex.dirty && editorSync.memIndex.remoteChanged,
    () => {
      editorSync.memIndex.dirty = false;
      editorSync.memIndex.baseline = null;
      editorSync.memIndex.remoteChanged = false;
      if (state.memory && state.config) renderMemory(state.memory, state.config);
    }
  );

  if (editor && (editorSync.memIndex.dirty || document.activeElement === editor)) {
    const curVal = editor.value || "";
    const curLines = curVal ? curVal.split(/\r?\n/).length : 0;
    updateMemoryIndexMeter(curLines, curVal.length, cfg);
  } else {
    updateMemoryIndexMeter(mem.lineCount, mem.charCount, cfg);
  }

  const acctEl = document.getElementById("acct-mem-editor");
  const incomingAcct = String(state.accountMemoryContent || "");
  if (!editorSync.acctMem.dirty) {
    if (acctEl && document.activeElement !== acctEl && acctEl.value !== incomingAcct) {
      acctEl.value = incomingAcct;
    }
    editorSync.acctMem.baseline = incomingAcct;
    editorSync.acctMem.remoteChanged = false;
  } else if (editorSync.acctMem.baseline !== null && incomingAcct !== editorSync.acctMem.baseline) {
    editorSync.acctMem.remoteChanged = true;
  }
  renderConflictBanner(
    "banner-acct-mem-conflict",
    "ACCOUNT_MEMORY.md",
    editorSync.acctMem.dirty && editorSync.acctMem.remoteChanged,
    () => {
      editorSync.acctMem.dirty = false;
      editorSync.acctMem.baseline = null;
      editorSync.acctMem.remoteChanged = false;
      if (state.memory && state.config) renderMemory(state.memory, state.config);
    }
  );

  const acctEnabled = Boolean(cfg.memory?.useAccountMemory);
  const acctToggle = document.getElementById("mem-toggle-acct-mem");
  if (acctToggle) {
    acctToggle.checked = acctEnabled;
  }
  const acctBadge = document.getElementById("acct-mem-isolation-badge");
  if (acctBadge) {
    acctBadge.textContent = acctEnabled ? "Enabled in Context" : "Isolated (Off)";
    acctBadge.className = `badge settings-summary-meta ${acctEnabled ? "warn" : "ok"}`;
  }
  const acctDetails = document.getElementById("acct-mem-details");
  if (acctDetails && !acctMemDetailsTouched) {
    settingAcctMemOpenProgrammatically = true;
    try {
      acctDetails.open = Boolean(acctEnabled || editorSync.acctMem.dirty);
    } finally {
      settingAcctMemOpenProgrammatically = false;
    }
  }
  syncMemorySaveButtons();

  const tList = document.getElementById("memory-topics-list");
  tList.replaceChildren();
  if ((mem.topics || []).length === 0) {
    const emptyItem = document.createElement("li");
    emptyItem.className = "muted";
    emptyItem.textContent = "No topic files yet.";
    tList.appendChild(emptyItem);
    return;
  }
  for (const t of mem.topics) {
    const raw = String(t.content || "");
    const summaryMatch = raw.match(/^>\s*Summary:\s*(.+)$/m);
    const byThreadMatch = raw.match(/^>\s*Updated-By-Thread:\s*(.+)$/m);
    const updatedAtMatch = raw.match(/^>\s*Updated-At:\s*(.+)$/m);

    const row = document.createElement("li");
    row.className = "lib-item row-between";
    const info = document.createElement("div");
    const name = document.createElement("span");
    name.className = "mono font-semibold";
    name.textContent = `topics/${t.filename}`;
    info.appendChild(name);
    if (summaryMatch) {
      const sumEl = document.createElement("div");
      sumEl.className = "muted";
      sumEl.textContent = summaryMatch[1].trim();
      info.appendChild(sumEl);
    }
    if (byThreadMatch || updatedAtMatch) {
      const provEl = document.createElement("div");
      provEl.className = "muted mono";
      if (byThreadMatch) {
        provEl.appendChild(document.createTextNode(`Updated by thread ${byThreadMatch[1].trim()}`));
        if (updatedAtMatch) {
          provEl.appendChild(document.createTextNode(" • "));
          provEl.appendChild(formatTimestampEl(updatedAtMatch[1].trim()));
        }
      } else if (updatedAtMatch) {
        provEl.append(document.createTextNode("Updated "), formatTimestampEl(updatedAtMatch[1].trim()));
      }
      info.appendChild(provEl);
    }

    const btns = document.createElement("div");
    btns.className = "cluster-sm";
    const bView = document.createElement("button");
    bView.type = "button";
    bView.className = "small";
    bView.setAttribute("data-focus-key", `topic-view-${t.slug}`);
    bView.setAttribute("aria-label", `View ${t.filename}`);
    bView.textContent = "View";
    bView.addEventListener("click", () => {
      document.getElementById("dlg-prev-title").textContent = t.filename;
      document.getElementById("dlg-prev-code").textContent = t.content;
      openDialog("dlg-preview");
    });
    const bDel = document.createElement("button");
    bDel.type = "button";
    bDel.className = "btn-quiet-danger small";
    bDel.setAttribute("data-focus-key", `topic-del-${t.slug}`);
    bDel.setAttribute("aria-label", `Delete ${t.filename}`);
    bDel.textContent = "Delete";
    bDel.addEventListener("click", () => {
      openConfirmDialog({
        title: "Delete Memory Topic",
        message: `Permanently delete memory topic "topics/${t.filename}"? This removes the file from disk.`,
        confirmLabel: "Delete Topic",
        onConfirm: async () => {
          await api("/api/memory/delete-topic", { topicSlug: t.slug });
          showToast(`Deleted topic ${t.filename}`);
          await refreshState();
        }
      });
    });
    btns.append(bView, bDel);
    row.append(info, btns);
    tList.appendChild(row);
  }
}

function renderRepositoriesList(rEl, repos) {
  if (!rEl) return;
  rEl.replaceChildren();
  if (!repos || repos.length === 0) {
    const emptyItem = document.createElement("li");
    emptyItem.className = "muted";
    emptyItem.textContent = "No Git repositories bound yet.";
    rEl.appendChild(emptyItem);
    return;
  }
  const prefix = rEl.id || "repos";
  for (const r of repos) {
    const row = document.createElement("li");
    row.className = "lib-item row-between";
    const info = document.createElement("div");
    const st = document.createElement("strong");
    st.textContent = `${r.name} (${r.default_branch})`;
    const pth = document.createElement("div");
    pth.className = "muted mono";
    pth.textContent = r.local_path;
    info.append(st, pth);

    const bUnbind = document.createElement("button");
    bUnbind.type = "button";
    bUnbind.className = "btn-quiet-danger small";
    bUnbind.setAttribute("data-focus-key", `${prefix}-unbind-${r.repo_id}`);
    bUnbind.setAttribute("aria-label", `Unbind ${r.name}`);
    bUnbind.textContent = "Unbind";
    bUnbind.addEventListener("click", () => {
      openConfirmDialog({
        title: "Unbind Git Repository",
        message: `Unbind repository "${r.name}" (${r.local_path}) from this project? Local Git files on disk will not be deleted.`,
        confirmLabel: "Unbind Repo",
        onConfirm: async () => {
          await api("/api/repos/unbind", { repoId: r.repo_id });
          showToast(`Unbound repository ${r.name}`);
          await refreshState();
        }
      });
    });
    row.append(info, bUnbind);
    rEl.appendChild(row);
  }
}

function renderPrs(repos, prs) {
  renderRepositoriesList(document.getElementById("repos-list"), repos);

  const list = document.getElementById("prs-list");
  list.replaceChildren();
  if (prs.length === 0) {
    const emptyItem = document.createElement("li");
    emptyItem.className = "muted";
    emptyItem.textContent = "No Pull Requests tracked yet. Click \"Sync via gh\" or let worker threads open PRs to monitor CI checks.";
    list.appendChild(emptyItem);
    return;
  }
  prs.forEach((pr, idx) => {
    const card = document.createElement("li");
    card.className = "pr-item";
    const top = document.createElement("div");
    top.className = "row-between";
    const st = document.createElement("strong");
    st.textContent = `#${pr.pr_number} ${pr.title}`;
    const badges = document.createElement("div");
    badges.className = "cluster-sm";
    const rankBadge = document.createElement("span");
    rankBadge.className = "badge";
    rankBadge.textContent = `Merge #${pr.merge_order_rank || idx + 1}`;
    const ci = document.createElement("span");
    ci.className = `badge ${pr.ci_status === "passing" ? "ok" : pr.ci_status === "pending" ? "warn" : "err"}`;
    ci.textContent = `CI: ${pr.ci_status} • ${pr.review_decision}`;
    badges.append(rankBadge, ci);
    if (Number(pr.additions || 0) > 0 || Number(pr.deletions || 0) > 0) {
      const diffBadge = document.createElement("span");
      diffBadge.className = "badge mono";
      diffBadge.textContent = `+${Number(pr.additions || 0)} / -${Number(pr.deletions || 0)}`;
      badges.appendChild(diffBadge);
    }
    top.append(st, badges);

    const bottom = document.createElement("div");
    bottom.className = "row-between mt-sm";
    const branch = document.createElement("span");
    branch.className = "muted mono";
    branch.textContent = `${pr.head_branch} → ${pr.base_branch} (Auto-Fix strikes: ${pr.autofix_attempts}/3)`;

    const controls = document.createElement("div");
    controls.className = "cluster";

    const bUp = document.createElement("button");
    bUp.type = "button";
    bUp.className = "small icon-btn";
    setButtonContent(bUp, "↑", "");
    bUp.setAttribute("aria-label", `Move PR #${pr.pr_number} up in merge order`);
    bUp.title = `Move PR #${pr.pr_number} up in merge order`;
    bUp.disabled = idx === 0;
    if (idx === 0) bUp.dataset.lockedDisabled = "1";
    bUp.addEventListener("click", () => withButtonBusy(bUp, async () => {
      const ids = prs.map((x) => x.pr_id);
      [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
      try {
        await api("/api/prs/reorder", { orderedPrIds: ids });
        await refreshState();
      } catch (e) { showToast(e.message, true); }
    }));

    const bDown = document.createElement("button");
    bDown.type = "button";
    bDown.className = "small icon-btn";
    setButtonContent(bDown, "↓", "");
    bDown.setAttribute("aria-label", `Move PR #${pr.pr_number} down in merge order`);
    bDown.title = `Move PR #${pr.pr_number} down in merge order`;
    bDown.disabled = idx === prs.length - 1;
    if (idx === prs.length - 1) bDown.dataset.lockedDisabled = "1";
    bDown.addEventListener("click", () => withButtonBusy(bDown, async () => {
      const ids = prs.map((x) => x.pr_id);
      [ids[idx], ids[idx + 1]] = [ids[idx + 1], ids[idx]];
      try {
        await api("/api/prs/reorder", { orderedPrIds: ids });
        await refreshState();
      } catch (e) { showToast(e.message, true); }
    }));

    const chkWrap = document.createElement("div");
    chkWrap.className = "inline-check text-xs";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.id = `pr-af-${pr.pr_id}`;
    chk.checked = Boolean(pr.autofix_enabled);
    chk.addEventListener("change", async () => {
      try {
        await api("/api/prs/toggle-autofix", { prId: pr.pr_id, enabled: chk.checked });
        await refreshState();
      } catch (e) { showToast(e.message, true); }
    });
    const lbl = document.createElement("label");
    lbl.htmlFor = chk.id;
    lbl.textContent = "Auto-Fix CI";
    chkWrap.append(chk, lbl);

    controls.append(bUp, bDown, chkWrap);
    bottom.append(branch, controls);
    card.append(top, bottom);
    list.appendChild(card);
  });
}

function renderDiagnosticsSections(diagnostics) {
  const pList = document.getElementById("plugins-list");
  if (pList) {
    pList.replaceChildren();
    const plugins = diagnostics?.plugins || [];
    if (plugins.length === 0) {
      const emptyItem = document.createElement("li");
      emptyItem.className = "muted";
      emptyItem.textContent = "No plugins discovered.";
      pList.appendChild(emptyItem);
    } else {
      for (const pl of plugins) {
        const row = document.createElement("li");
        row.className = "lib-item row-between";
        const info = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = `${pl.name} v${pl.version}`;
        info.appendChild(title);
        if (pl.description) {
          const sub = document.createElement("div");
          sub.className = "muted";
          sub.textContent = pl.description;
          info.appendChild(sub);
        }
        if (pl.customizationUri && String(pl.customizationUri).startsWith("customization://")) {
          const uriBtn = document.createElement("button");
          uriBtn.type = "button";
          uriBtn.className = "custom-copy-btn mono mt-xs";
          uriBtn.setAttribute("aria-label", `Copy customization URI ${pl.customizationUri}`);
          uriBtn.textContent = pl.customizationUri;
          uriBtn.addEventListener("click", async () => {
            try {
              if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(pl.customizationUri);
                showToast(`Copied ${pl.customizationUri}`);
                return;
              }
            } catch {}
            showToast(`Open in Antigravity: ${pl.customizationUri}`);
          });
          info.appendChild(uriBtn);
        }
        const badge = document.createElement("span");
        badge.className = `badge ${pl.enabled ? "ok" : "warn"}`;
        badge.textContent = pl.enabled ? "enabled" : "disabled";
        row.append(info, badge);
        pList.appendChild(row);
      }
    }
  }

  const cList = document.getElementById("connectors-list");
  if (cList) {
    cList.replaceChildren();
    const conn = diagnostics?.connectors;
    if (!conn) {
      const emptyItem = document.createElement("li");
      emptyItem.className = "muted";
      emptyItem.textContent = "Diagnostics unavailable.";
      cList.appendChild(emptyItem);
    } else {
      const bs = conn.builtinSwarm;
      const rows = [
        ["MCP Server", conn.mcpServer?.ok, conn.mcpServer?.label || "agy_projects_mcp"],
        ["Built-in Swarm", bs?.ok, bs?.summary || (bs?.unsupportedReason ? `Disabled (${bs.unsupportedReason})` : "No active Swarm detected yet")],
        ["GitHub CLI (gh)", conn.githubCli?.ok, conn.githubCli?.summary || (conn.githubCli?.installed ? "Installed" : "Not found")],
        ["Google Drive Skill", conn.googleDrive?.ok, conn.googleDrive?.ok ? "gdrive SKILL.md available" : "gdrive plugin not installed"],
        ["Contextual RAG Python Env", conn.ragVenv?.ok, conn.ragVenv?.pythonPath || "Not ready"],
        ["Headless SDK Auth", conn.headlessSdk?.ok, conn.headlessSdk?.summary || "Set GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=1)"],
        ["Plugin OAuth Accounts", conn.pluginAccounts?.ok, conn.pluginAccounts?.summary || "No OAuth account files detected"]
      ];
      for (const [label, ok, detail] of rows) {
        const item = document.createElement("li");
        item.className = "lib-item row-between";
        const left = document.createElement("div");
        const st = document.createElement("strong");
        st.textContent = label;
        const sub = document.createElement("div");
        sub.className = "muted mono";
        sub.textContent = String(detail || "");
        left.append(st, sub);
        const b = document.createElement("span");
        b.className = `badge ${ok ? "ok" : "warn"}`;
        b.textContent = ok ? "Connected" : "Needs Setup";
        item.append(left, b);
        cList.appendChild(item);
      }
    }
  }

  const sRefHost = document.getElementById("secret-refs-status");
  if (sRefHost) {
    sRefHost.replaceChildren();
    for (const sr of diagnostics?.secretRefs || []) {
      const b = document.createElement("span");
      b.className = `badge ${sr.present ? "ok" : "err"}`;
      b.textContent = `${sr.name}: ${sr.present ? "present" : "missing"}`;
      sRefHost.appendChild(b);
    }
  }
}

function renderSettings(cfg, routines, snapshots, diagnostics) {
  populateModelCatalogSelects();
  const themeSel = document.getElementById("set-theme-mode");
  if (themeSel && document.activeElement !== themeSel) {
    themeSel.value = getStoredThemeMode();
  }

  const incomingSettingsBaseline = computeSettingsBaseline(cfg);
  const settingsDirty = editorSync.settings.dirty;
  if (!settingsDirty) {
    editorSync.settings.baseline = incomingSettingsBaseline;
    editorSync.settings.remoteChanged = false;
  } else if (editorSync.settings.baseline !== null && incomingSettingsBaseline !== editorSync.settings.baseline) {
    editorSync.settings.remoteChanged = true;
  }
  syncSettingsStickyBar();
  renderConflictBanner(
    "banner-settings-conflict",
    "Project settings",
    editorSync.settings.dirty && editorSync.settings.remoteChanged,
    () => {
      setSettingsDirty(false);
      editorSync.settings.baseline = null;
      editorSync.settings.remoteChanged = false;
      if (state.config) {
        renderSettings(state.config, state.routines || [], state.snapshots || [], state.diagnostics || null);
      }
    }
  );

  const setIfClean = (id, val) => {
    if (settingsDirty) return;
    const el = document.getElementById(id);
    const next = String(val ?? "");
    if (el && document.activeElement !== el && el.value !== next) el.value = next;
  };
  const setSelectIfClean = (id, val) => {
    if (settingsDirty) return;
    const el = document.getElementById(id);
    if (!el || document.activeElement === el) return;
    const v = val || "inherit";
    if (!Array.from(el.options).some((o) => o.value === v)) {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      el.appendChild(opt);
    }
    if (el.value !== v) el.value = v;
  };
  const setCheckIfClean = (id, checked) => {
    if (settingsDirty) return;
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(checked);
  };

  // 1. General & Models
  setIfClean("set-name", cfg.name);
  setIfClean("set-goal", cfg.goal);
  setSelectIfClean("set-coordinator-model", cfg.models?.coordinatorModel || "inherit");
  setSelectIfClean("set-default-model", cfg.models?.defaultThreadModel || "inherit");
  const ro = cfg.models?.roleOverrides || {};
  setSelectIfClean("set-role-explorer", ro.explorer || "inherit");
  setSelectIfClean("set-role-implementer", ro.implementer || "inherit");
  setSelectIfClean("set-role-verifier", ro.verifier || "inherit");
  setSelectIfClean("set-role-pr-fixer", ro["pr-fixer"] || ro.pr_fixer || "inherit");

  setIfClean("set-max-threads", cfg.orchestration?.maxConcurrentThreads ?? 5);
  setIfClean("set-max-daily", cfg.orchestration?.maxNewThreadsPerDay ?? 200);
  setIfClean("set-idle-days", cfg.orchestration?.idleAutoResolveDays ?? 7);
  setIfClean("set-ws-mode", cfg.orchestration?.defaultWorkspaceMode || "share");
  setIfClean("set-exec-engine", cfg.orchestration?.executionEngine || "swarm");
  setIfClean("set-claim-ttl", cfg.orchestration?.dispatchClaimTtlSeconds ?? 600);
  setIfClean("set-match-ttl", cfg.orchestration?.dispatchMatchTtlSeconds ?? 300);
  setCheckIfClean("set-require-approval", cfg.orchestration?.requireApprovalBeforeSpawn !== false);
  setCheckIfClean("set-auto-swarm-monitor", cfg.orchestration?.autoSpawnSwarmMonitor === true);

  const btnSetPause = document.getElementById("btn-set-pause-resume");
  if (btnSetPause) {
    if (cfg.status === "archived") {
      btnSetPause.hidden = true;
      btnSetPause.disabled = true;
    } else {
      btnSetPause.hidden = false;
      btnSetPause.disabled = false;
      btnSetPause.textContent = cfg.status === "paused" ? "Resume Project" : "Pause Project";
    }
  }

  const btnArch = document.getElementById("btn-archive-project");
  if (btnArch) {
    if (cfg.status === "archived") {
      setButtonContent(btnArch, "↺", "Unarchive Project");
    } else {
      btnArch.textContent = "Archive Project";
    }
    btnArch.className = cfg.status === "archived" ? "primary small" : "danger small";
  }

  // 2. Memory & Contextual RAG (Standing Instructions & Account Memory live in Memory & Rules tab)
  setIfClean("set-max-mem-lines", cfg.memory?.maxIndexLines ?? 200);
  setIfClean("set-max-mem-chars", cfg.memory?.maxIndexChars ?? 16000);
  setIfClean("set-pin-threshold", cfg.memory?.autoPinLibraryTokenThreshold ?? 15000);
  setIfClean("set-emb-provider", cfg.memory?.embeddingProvider);
  setIfClean("set-cloud-model", cfg.memory?.cloudEmbeddingModel);
  setIfClean("set-header-mode", cfg.memory?.contextualHeaderMode || "structural_offline");
  setCheckIfClean("set-paid-tier", Boolean(cfg.memory?.cloudPaidTierConfirmed));

  // 3. Environment & Repositories
  renderRepositoriesList(document.getElementById("settings-repos-list"), state.repositories || []);
  setIfClean("set-sandbox-mode", cfg.environment?.sandboxMode || "inherit");
  setIfClean("set-network-policy", cfg.environment?.networkPolicy || "inherit");
  setIfClean("set-setup-cmd", cfg.environment?.setupCommand || "");
  const envVarsText = Object.entries(cfg.environment?.envVars || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  setIfClean("set-env-vars", envVarsText);
  const secretRefsText = Array.isArray(cfg.environment?.secretRefs)
    ? cfg.environment.secretRefs.join(", ")
    : "";
  setIfClean("set-secret-refs", secretRefsText);

  // 4 & 5. Plugins, Connectors & Secret Ref Badges
  renderDiagnosticsSections(diagnostics);

  const rList = document.getElementById("routines-list");
  rList.replaceChildren();
  if (routines.length === 0) {
    const emptyItem = document.createElement("li");
    emptyItem.className = "muted";
    emptyItem.textContent = "No scheduled routines configured yet.";
    rList.appendChild(emptyItem);
  }
  for (const r of routines) {
    const li = document.createElement("li");
    li.className = "lib-item row-between";
    const txt = document.createElement("div");
    const titleRow = document.createElement("div");
    titleRow.className = "cluster-sm";
    const s = document.createElement("strong");
    s.textContent = `${r.name} (${r.cron_expr})`;
    titleRow.appendChild(s);
    if (!r.enabled) {
      const disBadge = document.createElement("span");
      disBadge.className = "badge";
      disBadge.textContent = "Disabled";
      titleRow.appendChild(disBadge);
    }
    if (r.last_error) {
      const errBadge = document.createElement("span");
      errBadge.className = "badge err";
      errBadge.textContent = `Failed (${r.consecutive_failures || 1}x)`;
      titleRow.appendChild(errBadge);
    }
    const m = document.createElement("div");
    m.className = "muted mono";
    m.appendChild(document.createTextNode(`Role: ${r.target_role} • Mode: ${r.workspace_mode || "share"} • Next: `));
    if (r.enabled && r.next_run_at) {
      m.appendChild(formatTimestampEl(r.next_run_at));
    } else {
      m.appendChild(document.createTextNode(r.enabled ? "scheduled" : "disabled"));
    }
    txt.append(titleRow, m);
    if (r.last_error) {
      const errLine = document.createElement("div");
      errLine.className = "text-danger text-xs mt-xs";
      errLine.textContent = r.last_error;
      txt.appendChild(errLine);
    }

    const btns = document.createElement("div");
    btns.className = "cluster-sm";
    const bRun = document.createElement("button");
    bRun.type = "button";
    bRun.className = "small";
    bRun.setAttribute("data-focus-key", `rt-run-${r.routine_id}`);
    bRun.setAttribute("aria-label", `Run ${r.name}`);
    setButtonContent(bRun, "▶", "Run Now");
    bRun.addEventListener("click", () => withButtonBusy(bRun, async () => {
      try {
        await api("/api/routines/run-now", { routineId: r.routine_id }, { timeoutMs: 30000 });
        showToast(`Triggered ${r.name}`);
        await refreshState();
      } catch (e) { showToast(e.message, true); }
    }));
    const bToggle = document.createElement("button");
    bToggle.type = "button";
    bToggle.className = "small";
    bToggle.setAttribute("data-focus-key", `rt-toggle-${r.routine_id}`);
    bToggle.setAttribute("aria-label", `${r.enabled ? "Disable" : "Enable"} ${r.name}`);
    bToggle.textContent = r.enabled ? "Disable" : "Enable";
    bToggle.addEventListener("click", () => withButtonBusy(bToggle, async () => {
      try {
        await api("/api/routines/upsert", {
          routineId: r.routine_id,
          name: r.name,
          cronExpr: r.cron_expr,
          targetRole: r.target_role,
          workspaceMode: r.workspace_mode || "share",
          prompt: r.prompt,
          enabled: !r.enabled
        });
        showToast(r.enabled ? `Disabled ${r.name}` : `Enabled ${r.name}`);
        await refreshState();
      } catch (e) { showToast(e.message, true); }
    }));
    const bEdit = document.createElement("button");
    bEdit.type = "button";
    bEdit.className = "small";
    bEdit.setAttribute("data-focus-key", `rt-edit-${r.routine_id}`);
    bEdit.setAttribute("aria-label", `Edit ${r.name}`);
    bEdit.textContent = "Edit";
    bEdit.addEventListener("click", () => {
      document.getElementById("dlg-rt-title").textContent = "Edit Scheduled Cron Routine";
      document.getElementById("rt-id").value = r.routine_id;
      document.getElementById("rt-name").value = r.name || "";
      document.getElementById("rt-cron").value = r.cron_expr || "0 9 * * 1-5";
      document.getElementById("rt-role").value = r.target_role || "explorer";
      document.getElementById("rt-ws-mode").value = r.workspace_mode || "share";
      document.getElementById("rt-enabled").checked = Boolean(r.enabled);
      document.getElementById("rt-prompt").value = r.prompt || "";
      openDialog("dlg-routine");
    });
    const bDel = document.createElement("button");
    bDel.type = "button";
    bDel.className = "btn-quiet-danger small";
    bDel.setAttribute("data-focus-key", `rt-del-${r.routine_id}`);
    bDel.setAttribute("aria-label", `Delete ${r.name}`);
    bDel.textContent = "Delete";
    bDel.addEventListener("click", () => {
      openConfirmDialog({
        title: "Delete Scheduled Routine",
        message: `Permanently delete routine "${r.name}" (${r.cron_expr})? It will no longer run on schedule.`,
        confirmLabel: "Delete Routine",
        onConfirm: async () => {
          await api("/api/routines/delete", { routineId: r.routine_id });
          showToast(`Deleted routine ${r.name}`);
          await refreshState();
        }
      });
    });
    btns.append(bRun, bToggle, bEdit, bDel);
    li.append(txt, btns);
    rList.appendChild(li);
  }

  // 6. Sharing, RBAC & Point-in-Time Snapshots
  const rawVis = cfg.sharing?.visibility || "private";
  const visEl = document.getElementById("set-visibility");
  const nextVis = rawVis === "team" || rawVis === "public" ? "organization" : rawVis;
  if (visEl && document.activeElement !== visEl && visEl.value !== nextVis) {
    visEl.value = nextVis;
  }
  const mList = document.getElementById("members-list");
  mList.replaceChildren();
  const roleLabels = { editor: "Can edit", viewer: "Can view", owner: "Owner" };
  const members = Array.isArray(cfg.sharing?.members) ? cfg.sharing.members : [];
  for (let idx = 0; idx < members.length; idx++) {
    const mem = members[idx];
    const row = document.createElement("li");
    row.className = "lib-item row-between";
    const left = document.createElement("span");
    left.className = "mono";
    left.textContent = `${mem.principal} (${roleLabels[mem.role] || mem.role})`;
    row.appendChild(left);
    if (members.length > 1) {
      const bRem = document.createElement("button");
      bRem.type = "button";
      bRem.className = "btn-quiet-danger small";
      bRem.setAttribute("data-focus-key", `mem-rem-${mem.principal}`);
      bRem.setAttribute("aria-label", `Remove member ${mem.principal}`);
      bRem.textContent = "Remove";
      bRem.addEventListener("click", () => {
        openConfirmDialog({
          title: "Remove Project Member",
          message: `Remove "${mem.principal}" from this project's access list?`,
          confirmLabel: "Remove Member",
          onConfirm: async () => {
            const latestMembers = Array.isArray(state.config?.sharing?.members) ? state.config.sharing.members : members;
            const nextMembers = latestMembers.filter((m) => m.principal !== mem.principal);
            await api("/api/settings/update", {
              sharing: { ...(state.config?.sharing || cfg.sharing || {}), members: nextMembers }
            });
            showToast(`Removed member ${mem.principal}`);
            await refreshState();
          }
        });
      });
      row.appendChild(bRem);
    }
    mList.appendChild(row);
  }

  const feedCount = snapshots.filter((s) => Boolean(s.published_to_feed)).length;
  const feedBadge = document.getElementById("snapshots-feed-badge");
  if (feedBadge) {
    feedBadge.textContent = `${feedCount} in Activity Feed`;
    feedBadge.className = `badge ${feedCount > 0 ? "ok" : ""}`;
  }

  const sumGen = document.getElementById("set-summary-general");
  if (sumGen) {
    const stLabel = cfg.status ? cfg.status.charAt(0).toUpperCase() + cfg.status.slice(1) : "Active";
    sumGen.textContent = `${stLabel} · ${getStoredThemeMode()}`;
  }
  const sumMod = document.getElementById("set-summary-models");
  if (sumMod) {
    sumMod.textContent = `${cfg.models?.defaultThreadModel || "inherit"} · ${cfg.orchestration?.defaultWorkspaceMode || "share"}`;
  }
  const sumOrch = document.getElementById("set-summary-orch");
  if (sumOrch) {
    sumOrch.textContent = `${cfg.orchestration?.executionEngine || "swarm"} · max ${cfg.orchestration?.maxConcurrentThreads ?? 5}`;
  }
  const sumRt = document.getElementById("set-summary-routines");
  if (sumRt) {
    const plCount = (diagnostics?.plugins || []).length;
    sumRt.textContent = `${plCount} ${plCount === 1 ? "plugin" : "plugins"} · ${routines.length} ${routines.length === 1 ? "routine" : "routines"}`;
  }
  const sumDiag = document.getElementById("set-summary-diagnostics");
  if (sumDiag) {
    const conn = diagnostics?.connectors;
    if (!conn) {
      sumDiag.textContent = "Inspect status";
    } else {
      const checks = [
        conn.mcpServer?.ok,
        conn.builtinSwarm?.ok,
        conn.githubCli?.ok,
        conn.googleDrive?.ok,
        conn.ragVenv?.ok,
        conn.headlessSdk?.ok,
        conn.pluginAccounts?.ok
      ];
      const okCount = checks.filter(Boolean).length;
      sumDiag.textContent = `${okCount}/${checks.length} connected`;
    }
  }
  const sumShare = document.getElementById("set-summary-sharing");
  if (sumShare) {
    const visLabel = nextVis === "organization" ? "Organization" : "Private";
    sumShare.textContent = `${visLabel} · ${snapshots.length} ${snapshots.length === 1 ? "snapshot" : "snapshots"}`;
  }

  const feedOnly = Boolean(document.getElementById("chk-feed-only")?.checked);
  const visibleSnaps = feedOnly ? snapshots.filter((s) => Boolean(s.published_to_feed)) : snapshots;
  const sList = document.getElementById("snapshots-list");
  sList.replaceChildren();
  if (visibleSnaps.length === 0) {
    const emptyItem = document.createElement("li");
    emptyItem.className = "muted";
    emptyItem.textContent = feedOnly ? "No snapshots published to the feed yet." : "No snapshots created yet.";
    sList.appendChild(emptyItem);
  }
  for (const s of visibleSnaps) {
    const li = document.createElement("li");
    li.className = "lib-item row-between";
    const info = document.createElement("div");
    const titleRow = document.createElement("div");
    titleRow.className = "cluster-sm";
    const st = document.createElement("strong");
    st.textContent = s.title;
    titleRow.appendChild(st);
    if (s.published_to_feed) {
      const fBadge = document.createElement("span");
      fBadge.className = "badge ok";
      fBadge.textContent = "Feed";
      titleRow.appendChild(fBadge);
    }
    const meta = document.createElement("div");
    meta.className = "muted mono";
    meta.appendChild(document.createTextNode(`Cutoff step #${s.max_step_index}`));
    if (s.created_at) {
      meta.appendChild(document.createTextNode(" • "));
      meta.appendChild(formatTimestampEl(s.created_at));
    }
    info.append(titleRow, meta);

    const btns = document.createElement("div");
    btns.className = "cluster-sm";
    const bPrev = document.createElement("button");
    bPrev.type = "button";
    bPrev.className = "small";
    bPrev.setAttribute("data-focus-key", `snap-prev-${s.snapshot_id}`);
    bPrev.setAttribute("aria-label", `Preview ${s.title}`);
    bPrev.textContent = "Preview";
    bPrev.addEventListener("click", () => withButtonBusy(bPrev, async () => {
      try {
        const prev = await api(`/api/snapshots/preview?snapshotId=${encodeURIComponent(s.snapshot_id)}`);
        document.getElementById("dlg-prev-title").textContent = prev.title || s.title;
        const turns = prev.jsonBundle?.turns || [];
        const textLines = [
          `Snapshot ID: ${prev.snapshotId} | Cutoff Step: #${prev.maxStepIndex} | Published to Feed: ${prev.publishedToFeed}`,
          `Privacy: ${prev.jsonBundle?.privacyNotice || "Sanitized point-in-time snapshot"}`,
          "",
          ...turns.map((t) => `[Step ${t.stepIndex}] ${String(t.role || "").toUpperCase()}:\n${t.content}`)
        ];
        document.getElementById("dlg-prev-code").textContent = textLines.join("\n\n");
        openDialog("dlg-preview");
      } catch (e) { showToast(e.message, true); }
    }));

    const bUpd = document.createElement("button");
    bUpd.type = "button";
    bUpd.className = "small";
    bUpd.setAttribute("data-focus-key", `snap-upd-${s.snapshot_id}`);
    bUpd.setAttribute("aria-label", `Update cutoff for ${s.title}`);
    setButtonContent(bUpd, "↻", "Update Cutoff");
    bUpd.addEventListener("click", () => withButtonBusy(bUpd, async () => {
      try {
        const updated = await api("/api/snapshots/update", { snapshotId: s.snapshot_id });
        showToast(`Refreshed snapshot cutoff to step #${updated.maxStepIndex}`);
        await refreshState();
      } catch (e) { showToast(e.message, true); }
    }));

    const bRev = document.createElement("button");
    bRev.type = "button";
    bRev.className = "danger small";
    bRev.setAttribute("data-focus-key", `snap-rev-${s.snapshot_id}`);
    bRev.setAttribute("aria-label", `Revoke snapshot ${s.snapshot_id}`);
    bRev.textContent = "Revoke";
    bRev.addEventListener("click", () => {
      openConfirmDialog({
        title: "Revoke Chat Snapshot",
        message: `Permanently revoke snapshot "${s.title}"? This removes it from the project and activity feed.`,
        confirmLabel: "Revoke Snapshot",
        onConfirm: async () => {
          await api("/api/snapshots/revoke", { snapshotId: s.snapshot_id });
          showToast(`Revoked snapshot "${s.title}"`);
          await refreshState();
        }
      });
    });

    btns.append(bPrev, bUpd, bRev);
    li.append(info, btns);
    sList.appendChild(li);
  }
}

// ---------- Event Listeners & Form Registrations ----------
function onId(id, eventName, handler) {
  const el = document.getElementById(id);
  if (el) el.addEventListener(eventName, handler);
}

onId("project-switcher", "change", async (e) => {
  if (!e.target.value) return;
  try {
    await api("/api/projects/select", { projectId: e.target.value });
    await refreshState();
  } catch (err) { showToast(err.message, true); }
});

onId("chk-show-archived", "change", () => renderAll());

onId("ov-goal-input", "focus", () => syncGoalSaveVisibility());
onId("ov-goal-input", "input", (e) => {
  draftGoalText = e.target.value;
  syncGoalSaveVisibility();
});
onId("ov-goal-input", "blur", () => syncGoalSaveVisibility());

onId("btn-ov-new-task", "click", () => {
  populateProposeRepoSelect();
  openDialog("dlg-propose-thread");
});

registerFormHandler("form-inline-goal", async () => {
  const nextGoal = document.getElementById("ov-goal-input").value.trim();
  await api("/api/settings/update", { goal: nextGoal });
  draftGoalText = null;
  showToast("Project goal updated");
  await refreshState();
  syncGoalSaveVisibility();
});

onId("btn-star", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  if (!state.config) return;
  try {
    await api("/api/projects/lifecycle", { starred: !state.config.starred });
    await refreshState();
  } catch (err) { showToast(err.message, true); }
}));

async function toggleProjectPauseResume(btn) {
  if (!state.config) return;
  await withButtonBusy(btn, async () => {
    const wasArchived = state.config.status === "archived";
    const next = state.config.status === "active" ? "paused" : "active";
    try {
      await api("/api/projects/lifecycle", { status: next });
      showToast(wasArchived ? "Project unarchived" : `Project ${next}`);
      await refreshState();
    } catch (err) { showToast(err.message, true); }
  });
}
onId("btn-pause-resume", "click", (e) => toggleProjectPauseResume(e.currentTarget));
onId("btn-set-pause-resume", "click", (e) => toggleProjectPauseResume(e.currentTarget));

onId("btn-td-wt-status", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  const tid = document.getElementById("steer-thread-id")?.value;
  if (!tid) return;
  clearDialogAlert("dlg-thread-detail");
  try {
    const res = await api("/api/worktrees/action", { action: "status", threadId: tid }, { timeoutMs: 30000 });
    const wtListEl = document.getElementById("td-worktree-list");
    const wtStatusEl = document.getElementById("td-wt-status");
    const entries =
      res.worktrees && typeof res.worktrees === "object"
        ? Object.values(res.worktrees).filter((e) => e && e.worktreePath)
        : [];
    const listText = entries.length > 0
      ? entries.map((e) => `${e.repoName || e.repoId}: ${e.worktreePath} (${e.branchName || ""})`).join("\n")
      : `${res.exists ? "Active" : "Missing"}: ${res.worktreePath || "(none)"} (${res.branchName || ""})`;
    const statusSummary = `Checked ${new Date().toLocaleTimeString()}: ${res.exists ? "Worktree exists on disk" : "Worktree not materialized on disk"}${res.dirty ? " (uncommitted changes)" : ""}`;
    worktreeInspectedStatus.set(tid, statusSummary);
    if (wtListEl) wtListEl.textContent = listText;
    if (wtStatusEl) {
      wtStatusEl.textContent = statusSummary;
      wtStatusEl.hidden = false;
    }
    setDialogAlert(
      "dlg-thread-detail",
      res.exists ? "Worktree exists on disk." : "Worktree not materialized on disk.",
      res.exists ? "ok" : "info"
    );
  } catch (err) {
    setDialogAlert("dlg-thread-detail", err.message || String(err), "error");
  }
}));

onId("btn-td-wt-cleanup", "click", () => {
  const tid = document.getElementById("steer-thread-id")?.value;
  if (!tid) return;
  const thread = (state.threads || []).find((x) => x.thread_id === tid);
  const label = thread?.title || tid;
  openConfirmDialog({
    title: "Clean Up Git Worktree",
    message: `Remove the managed Git worktree for "${label}"? Any uncommitted changes inside that worktree directory will be discarded.`,
    confirmLabel: "Clean Up Worktree",
    onConfirm: async () => {
      await api("/api/worktrees/action", { action: "cleanup", threadId: tid }, { timeoutMs: 30000 });
      worktreeInspectedStatus.delete(tid);
      await refreshState();
      const updated = (state.threads || []).find((x) => x.thread_id === tid);
      if (updated) populateThreadDetailModal(updated, { isLiveRefresh: false });
      const detailDlg = document.getElementById("dlg-thread-detail");
      if (detailDlg && detailDlg.open) {
        setDialogAlert(detailDlg, "Worktree cleaned up.", "ok");
      } else {
        showToast("Worktree cleaned up");
      }
    }
  });
});

onId("btn-archive-project", "click", async (e) => {
  if (!state.config) return;
  const next = state.config.status === "archived" ? "active" : "archived";
  if (next === "archived") {
    const projName = state.config.name || state.config.projectId || "this project";
    openConfirmDialog({
      title: "Archive Project",
      message: `Archive project "${projName}"? Background workers, scheduled routines, and PR watchers will be halted until unarchived.`,
      confirmLabel: "Archive Project",
      onConfirm: async () => {
        await api("/api/projects/lifecycle", { status: "archived" });
        showToast("Project archived");
        await refreshState();
      }
    });
    return;
  }
  await withButtonBusy(e.currentTarget, async () => {
    try {
      await api("/api/projects/lifecycle", { status: "active" });
      showToast("Project unarchived");
      await refreshState();
    } catch (err) { showToast(err.message, true); }
  });
});

function closeTopbarOverflowMenu() {
  const menu = document.getElementById("topbar-overflow-menu");
  if (menu && typeof menu.hidePopover === "function") {
    try { menu.hidePopover(); } catch {}
  }
}

onId("btn-new-project", "click", openNewProjectDialog);
onId("btn-refresh", "click", (e) => withButtonBusy(e.currentTarget, () => refreshState(false)));

onId("btn-open-coordinator", "click", (e) => withButtonBusy(e.currentTarget, openCoordinatorChat));
onId("btn-open-swarm-board", "click", openSwarmBoardModal);
onId("swarm-status-pill", "click", openSwarmBoardModal);

onId("btn-overflow-new-project", "click", () => {
  closeTopbarOverflowMenu();
  openNewProjectDialog();
});
onId("btn-overflow-open-chat", "click", (e) => {
  closeTopbarOverflowMenu();
  return withButtonBusy(e.currentTarget, openCoordinatorChat);
});
onId("btn-overflow-refresh", "click", (e) => {
  closeTopbarOverflowMenu();
  return withButtonBusy(e.currentTarget, () => refreshState(false));
});
onId("btn-overflow-swarm", "click", () => {
  closeTopbarOverflowMenu();
  openSwarmBoardModal();
});
onId("btn-sb-refresh", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  await loadProjectSwarmBoard({ force: true, scrollToBottom: true }).catch(() => {});
}));
onId("btn-sb-focus-coord", "click", (e) => withButtonBusy(e.currentTarget, openCoordinatorChat));

onId("btn-rollover-coordinator", "click", () => {
  if (!state.config) return;
  const currId = state.config.coordinatorConversationId || "none";
  const hasChk = state.wrapupCheckpoint ? "Wrap-up checkpoint found and ready to hydrate into next Coordinator." : "No wrapup_checkpoint.md found yet (optional: ask Coordinator to save_wrapup_checkpoint first).";
  document.getElementById("ro-status-text").textContent = `Current Coordinator: ${currId}. ${hasChk}`;
  openDialog("dlg-rollover");
});

async function submitRolloverCoordinator({ summary, newConvId }) {
  const trimmedSummary = String(summary || "").trim();
  let nextConvId = String(newConvId || "").trim();
  if (nextConvId) {
    await api("/api/projects/rollover", {
      newConversationId: nextConvId,
      summary: trimmedSummary
    });
    lastCoordinatorAttempt = null;
    return nextConvId;
  }
  await api("/api/projects/rollover", {
    summary: trimmedSummary
  });
  if (state.config?.status === "active") {
    try {
      const hostPid = await resolveHostProjectIdInUi();
      const ensureRes = await api("/api/coordinator/ensure", {
        projectId: state.config.projectId,
        autoSpawn: true,
        hostProjectId: hostPid || null,
        hostConversationId: HOST_CONVERSATION_ID || null
      });
      nextConvId = ensureRes?.coordinatorConversationId || "";
      if (nextConvId) {
        lastCoordinatorAttempt = null;
      } else {
        lastCoordinatorAttempt = {
          projectId: state.config.projectId,
          status: ensureRes?.timedOut ? "timed_out" : "spawn_failed",
          error: ensureRes?.error || "Replacement Coordinator launch returned no conversation ID."
        };
      }
    } catch (err) {
      lastCoordinatorAttempt = {
        projectId: state.config.projectId,
        status: "spawn_failed",
        error: err?.message || "Could not launch replacement Coordinator session."
      };
    }
  }
  return nextConvId;
}

registerFormHandler("form-rollover", async () => {
  const summary = document.getElementById("ro-summary").value.trim();
  const manualNewConvId = document.getElementById("ro-new-conv").value.trim();
  const wasActive = state.config?.status === "active";
  const newConvId = await submitRolloverCoordinator({ summary, newConvId: manualNewConvId });
  closeDialog("dlg-rollover");
  document.getElementById("ro-summary").value = "";
  document.getElementById("ro-new-conv").value = "";
  if (newConvId) {
    showToast(`Rolled over Coordinator to ${newConvId}`);
    openConversationInHost(newConvId, "Coordinator");
  } else if (wasActive && lastCoordinatorAttempt?.error) {
    showToast(
      `Archived previous Coordinator, but replacement launch failed: ${lastCoordinatorAttempt.error} Click Start Coordinator to retry.`,
      true
    );
  } else {
    showToast("Previous Coordinator archived; ready to bind new chat");
  }
  await refreshState();
});

onId("btn-td-open-conv", "click", () => {
  const t = (state.threads || []).find((x) => x.thread_id === inspectedThreadId);
  if (t?.conversation_id) openConversationInHost(t.conversation_id, t.title);
});

onId("btn-td-refresh-board", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  if (inspectedThreadId) await loadThreadSwarmBoard(inspectedThreadId, { force: true }).catch(() => {});
}));

registerFormHandler("form-switch-model", async () => {
  const threadId = document.getElementById("sm-thread-id").value;
  const customModel = document.getElementById("sm-custom-model").value.trim();
  const model = customModel || document.getElementById("sm-model").value;
  const res = await api("/api/threads/action", {
    action: "switch_model",
    threadId,
    model
  });
  document.getElementById("sm-custom-model").value = "";
  closeDialog("dlg-switch-model");
  if (res?.relayTimedOut) {
    showToast(`Model switch queued (${model}; Coordinator relay timed out)`, true);
  } else {
    showToast(`Dispatched Swarm model switch to ${model}`);
  }
  await refreshState();
});

registerFormHandler("form-kill-worker", async () => {
  const threadId = document.getElementById("kw-thread-id").value;
  const res = await api("/api/threads/action", {
    action: "kill_swarm_worker",
    threadId
  });
  closeDialog("dlg-kill-worker");
  if (res?.relayTimedOut) {
    showToast("Kill worker queued (Coordinator relay timed out)", true);
  } else {
    showToast("Kill Swarm worker dispatched to Coordinator");
  }
  await refreshState();
});

onId("steer-input", "keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    executeFormSubmission(document.getElementById("form-steer-thread"));
  }
});

registerFormHandler("form-steer-thread", async () => {
  const tid = document.getElementById("steer-thread-id").value;
  const msg = document.getElementById("steer-input").value.trim();
  const thread = (state.threads || []).find((x) => x.thread_id === tid);
  if (!thread) throw new Error("Selected thread is no longer present.");
  await sendThreadReplyOrSteer(thread, msg);
  document.getElementById("steer-input").value = "";
  closeDialog("dlg-thread-detail");
});

for (const fid of ["filter-bucket", "filter-repo", "filter-role", "filter-mode"]) {
  onId(fid, "change", () => renderThreads(state.threads || []));
}

onId("btn-start-all", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  try {
    await startSuggestedBatchFromUi({ mode: "all" });
  } catch (err) { showToast(err.message, true); }
}));

function populateProposeRepoSelect() {
  const sel = document.getElementById("pt-repo");
  if (!sel) return;
  const prev = sel.value;
  sel.replaceChildren();
  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = "Default / Any Repo";
  sel.appendChild(defOpt);
  for (const r of state.repositories || []) {
    const opt = document.createElement("option");
    opt.value = r.repo_id;
    opt.textContent = `${r.name} (${r.default_branch || "main"})`;
    sel.appendChild(opt);
  }
  sel.value = Array.from(sel.options).some((o) => o.value === prev) ? prev : "";
}

onId("btn-propose-thread", "click", () => {
  populateProposeRepoSelect();
  openDialog("dlg-propose-thread");
});

function buildNewTaskProposalPayload({ title, role, description, selectedModel, workspaceMode, repoId, ownedGlobsText }) {
  const ntModel = String(selectedModel || "inherit").trim() || "inherit";
  const isLegacyAlias = ntModel === "pro" || ntModel === "flash" || ntModel === "flash_lite";
  const payload = {
    title: String(title || "").trim(),
    role,
    description: String(description || "").trim()
  };
  if (workspaceMode) payload.workspaceMode = String(workspaceMode).trim();
  if (repoId) payload.repoId = String(repoId).trim();
  const globs = String(ownedGlobsText || "")
    .split(/[,\n]+/)
    .map((g) => g.trim())
    .filter(Boolean);
  if (globs.length > 0) payload.ownedGlobs = globs;
  if (ntModel !== "inherit") {
    if (isLegacyAlias) {
      payload.model = ntModel;
      if (shouldDispatchViaSwarmUi()) payload.swarmModel = ntModel;
    } else {
      payload.swarmModel = ntModel;
    }
  }
  return payload;
}

registerFormHandler("form-propose-thread", async () => {
  const ntModelEl = document.getElementById("nt-model");
  const wsModeEl = document.getElementById("pt-ws-mode");
  const repoEl = document.getElementById("pt-repo");
  const globsEl = document.getElementById("pt-owned-globs");
  const proposal = buildNewTaskProposalPayload({
    title: document.getElementById("pt-title").value,
    role: document.getElementById("pt-role").value,
    description: document.getElementById("pt-desc").value,
    selectedModel: ntModelEl ? ntModelEl.value : "inherit",
    workspaceMode: wsModeEl ? wsModeEl.value : "",
    repoId: repoEl ? repoEl.value : "",
    ownedGlobsText: globsEl ? globsEl.value : ""
  });
  await api("/api/threads/propose", {
    proposals: [proposal]
  });
  document.getElementById("pt-title").value = "";
  document.getElementById("pt-desc").value = "";
  if (ntModelEl) ntModelEl.value = "inherit";
  if (wsModeEl) wsModeEl.value = "";
  if (repoEl) repoEl.value = "";
  if (globsEl) globsEl.value = "";
  closeDialog("dlg-propose-thread");
  showToast("Thread added to Suggested");
  await refreshState();
});

// Library Drag-and-Drop (Recursive Folder Support) & Local Path Ingest
async function readAllDirectoryEntries(dirReader) {
  const entries = [];
  while (true) {
    const batch = await new Promise((resolve, reject) => dirReader.readEntries(resolve, reject));
    if (!batch || batch.length === 0) break;
    entries.push(...batch);
  }
  return entries;
}

async function traverseDropEntry(entry, outFiles) {
  if (!entry) return;
  if (entry.name === ".git" || entry.name === "node_modules") return;
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    if (file) {
      const rel = String(entry.fullPath || file.webkitRelativePath || file.name || "").replace(/^\/+/, "");
      outFiles.push({ file, relativePath: rel || file.name });
    }
  } else if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry.createReader());
    for (const child of children) {
      await traverseDropEntry(child, outFiles);
    }
  }
}

const dropzone = document.getElementById("upload-dropzone");
const fileInput = document.getElementById("lib-file-input") || document.getElementById("file-input");
const uploadPickBtn = document.getElementById("btn-upload-pick");
if (uploadPickBtn && fileInput) {
  uploadPickBtn.addEventListener("click", () => fileInput.click());
}
if (dropzone && fileInput) {
  if (!uploadPickBtn) {
    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInput.click();
      }
    });
  }
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", async (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    const entries = Array.from(e.dataTransfer?.items || [])
      .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
      .filter(Boolean);
    const fallbackFiles = Array.from(e.dataTransfer?.files || []);
    if (entries.length > 0) {
      const collected = [];
      for (const entry of entries) {
        await traverseDropEntry(entry, collected);
      }
      await handleFiles(collected.length > 0 ? collected : fallbackFiles);
    } else {
      await handleFiles(fallbackFiles);
    }
  });
  fileInput.addEventListener("change", async () => {
    await handleFiles(fileInput.files);
    fileInput.value = "";
  });
}

async function uploadLibraryFileStream(file, meta) {
  const buildHeaders = () => {
    const headers = {
      "Content-Type": "application/octet-stream",
      "X-Filename": encodeURIComponent(meta.filename),
      "X-Relative-Path": encodeURIComponent(meta.relativePath),
      "X-Mime-Type": encodeURIComponent(meta.mimeType),
      "X-Source-Type": encodeURIComponent(meta.sourceType || "upload"),
      "X-Category": encodeURIComponent(meta.category || "input"),
      "X-Allow-Large-Local": meta.allowLargeLocal ? "1" : "0"
    };
    if (sidecarToken) headers["X-Sidecar-Token"] = sidecarToken;
    if (state.workspacePath) headers["X-Workspace-Path"] = encodeURIComponent(state.workspacePath);
    if (state.activeProjectId) headers["X-Project-Id"] = encodeURIComponent(state.activeProjectId);
    return headers;
  };
  const doUpload = () =>
    fetchWithTimeout(
      apiUrl("/api/library/upload"),
      {
        method: "POST",
        headers: buildHeaders(),
        body: file,
        cache: "no-store"
      },
      120000
    );
  let res = await doUpload();
  if (res.status === 401) {
    const refreshed = await refreshSidecarToken();
    if (refreshed) res = await doUpload();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

async function handleFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  const allowLargeLocal = Boolean(document.getElementById("chk-allow-large-local")?.checked);
  const items = Array.from(fileList)
    .map((item) => {
      const file = item && item.file ? item.file : item;
      if (!file) return null;
      const relName = String((item && item.relativePath) || file.webkitRelativePath || file.name || "").replace(/^\/+/, "");
      return {
        file,
        filename: relName || file.name,
        relativePath: relName || file.name,
        mimeType: file.type || "application/octet-stream"
      };
    })
    .filter(Boolean);
  if (items.length === 0) return;

  const progressWrap = document.getElementById("upload-progress-wrap");
  const progressBar = document.getElementById("upload-progress-bar");
  const progressText = document.getElementById("upload-progress-text");
  if (progressWrap) progressWrap.hidden = false;
  if (progressBar) {
    progressBar.max = items.length;
    progressBar.value = 0;
  }

  try {
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      if (progressText) {
        progressText.textContent = `Uploading ${i + 1} of ${items.length}: ${entry.filename}…`;
      }
      try {
        await uploadLibraryFileStream(entry.file, {
          filename: entry.filename,
          relativePath: entry.relativePath,
          mimeType: entry.mimeType,
          category: "input",
          sourceType: "upload",
          allowLargeLocal
        });
        showToast(`Ingested ${entry.filename}`);
      } catch (err) {
        showToast(err.message, true);
      }
      if (progressBar) progressBar.value = i + 1;
    }
  } finally {
    if (progressWrap) progressWrap.hidden = true;
    if (progressBar) progressBar.value = 0;
    if (progressText) progressText.textContent = "";
  }
  await refreshState();
}

registerFormHandler("form-ingest-path", async () => {
  const sourcePath = document.getElementById("lib-local-path").value.trim();
  const allowLargeLocal = Boolean(document.getElementById("chk-allow-large-local")?.checked);
  await api(
    "/api/library/upload",
    {
      sourcePath,
      category: "input",
      sourceType: "local_file",
      allowLargeLocal
    },
    { timeoutMs: 120000 }
  );
  document.getElementById("lib-local-path").value = "";
  showToast("Ingested local file into Project Library");
  await refreshState();
});

onId("filter-lib-category", "change", () => renderLibrary(state.library));

async function triggerLibraryReindex(btn) {
  await withButtonBusy(btn, async () => {
    try {
      await api("/api/library/reindex", {}, { timeoutMs: 120000 });
      showToast("Background re-indexing started");
      await refreshState();
    } catch (err) { showToast(err.message, true); }
  });
}
onId("btn-reindex", "click", (e) => triggerLibraryReindex(e.currentTarget));
onId("btn-lib-reindex", "click", (e) => triggerLibraryReindex(e.currentTarget));
onId("btn-set-reindex", "click", (e) => triggerLibraryReindex(e.currentTarget));

registerFormHandler("form-rag-search", async () => {
  const q = document.getElementById("rag-query").value.trim();
  if (!q) return;
  const cat = document.getElementById("filter-lib-category")?.value || "all";
  const box = document.getElementById("rag-results");
  box.replaceChildren();
  const res = await api("/api/library/search", {
    query: q,
    categoryFilter: cat !== "all" ? cat : null,
    topK: 6
  });
  const modeLine = document.createElement("li");
  modeLine.className = "muted mono mb-xs";
  modeLine.textContent = `Mode: ${res.retrievalMode} • Hits: ${res.results.length}`;
  box.appendChild(modeLine);

  for (const hit of res.results) {
    const card = document.createElement("li");
    card.className = "lib-item";
    const top = document.createElement("div");
    top.className = "row-between";
    const t = document.createElement("strong");
    t.textContent = `${hit.title} (L${hit.startLine}-L${hit.endLine})`;
    const right = document.createElement("div");
    right.className = "cluster-sm";
    const sc = document.createElement("span");
    sc.className = "badge";
    sc.textContent = `RRF ${hit.rrfScore} (BM25 #${hit.bm25Rank || "-"}, Vec #${hit.vectorRank || "-"})`;
    const bPrevHit = document.createElement("button");
    bPrevHit.type = "button";
    bPrevHit.className = "small";
    bPrevHit.setAttribute("aria-label", `Preview ${hit.title} lines ${hit.startLine} to ${hit.endLine}`);
    bPrevHit.textContent = `Preview L${hit.startLine}–L${hit.endLine}`;
    bPrevHit.addEventListener("click", () => withButtonBusy(bPrevHit, async () => {
      try {
        const p = await api(`/api/library/preview?relPath=${encodeURIComponent(hit.relativePath)}`);
        const lines = String(p.content || "").split(/\r?\n/);
        const lo = Math.max(1, Number(hit.startLine || 1) - 5);
        const hi = Math.min(lines.length, Number(hit.endLine || lines.length) + 5);
        const numbered = [];
        for (let ln = lo; ln <= hi; ln++) {
          const marker = ln >= hit.startLine && ln <= hit.endLine ? ">" : " ";
          numbered.push(`${marker} ${String(ln).padStart(4, " ")} | ${lines[ln - 1] ?? ""}`);
        }
        document.getElementById("dlg-prev-title").textContent = `${hit.title} (L${hit.startLine}–L${hit.endLine})`;
        document.getElementById("dlg-prev-code").textContent = numbered.join("\n");
        openDialog("dlg-preview");
      } catch (err) { showToast(err.message, true); }
    }));
    right.append(sc, bPrevHit);
    top.append(t, right);

    if (hit.contextPrefix) {
      const ctx = document.createElement("div");
      ctx.className = "muted mono mt-xs";
      ctx.textContent = hit.contextPrefix;
      card.append(top, ctx);
    } else {
      card.appendChild(top);
    }

    const sn = document.createElement("div");
    sn.className = "mono mt-xs line-clamp-3";
    if (Array.isArray(hit.snippetSpans) && hit.snippetSpans.length > 0) {
      const codeEl = document.createElement("code");
      for (const seg of hit.snippetSpans) {
        const segText = String(seg?.text ?? "");
        if (!segText) continue;
        if (seg.highlight) {
          const mark = document.createElement("mark");
          mark.textContent = segText;
          codeEl.appendChild(mark);
        } else {
          codeEl.appendChild(document.createTextNode(segText));
        }
      }
      sn.replaceChildren(codeEl);
    } else {
      renderSafeSnippet(sn, hit.snippet);
    }
    card.appendChild(sn);
    box.appendChild(card);
  }
});

onId("acct-mem-details", "toggle", () => {
  if (!settingAcctMemOpenProgrammatically) {
    acctMemDetailsTouched = true;
  }
});

onId("mem-instructions-editor", "input", (e) => {
  editorSync.memInstructions.dirty =
    editorSync.memInstructions.baseline === null ? true : e.target.value !== editorSync.memInstructions.baseline;
  updateMemInstructionsHints(e.target.value);
  syncMemorySaveButtons();
});

onId("mem-index-editor", "input", (e) => {
  const val = String(e.target?.value || "");
  editorSync.memIndex.dirty =
    editorSync.memIndex.baseline === null ? true : val !== editorSync.memIndex.baseline;
  const lines = val ? val.split(/\r?\n/).length : 0;
  updateMemoryIndexMeter(lines, val.length, state.config);
  syncMemorySaveButtons();
});

onId("acct-mem-editor", "input", (e) => {
  editorSync.acctMem.dirty =
    editorSync.acctMem.baseline === null ? true : e.target.value !== editorSync.acctMem.baseline;
  syncMemorySaveButtons();
});

onId("mem-toggle-acct-mem", "change", async (e) => {
  const nextVal = Boolean(e.target.checked);
  try {
    await api("/api/settings/update", {
      memory: {
        ...(state.config?.memory || {}),
        useAccountMemory: nextVal
      }
    });
    showToast(nextVal ? "Account Memory enabled for this project" : "Account Memory isolated (off)");
    await refreshState();
  } catch (err) {
    e.target.checked = !nextVal;
    showToast(err.message, true);
  }
});

onId("btn-save-mem-instructions", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  try {
    const val = document.getElementById("mem-instructions-editor").value;
    await api("/api/settings/update", { instructions: val });
    editorSync.memInstructions.dirty = false;
    editorSync.memInstructions.baseline = val;
    editorSync.memInstructions.remoteChanged = false;
    syncMemorySaveButtons();
    renderConflictBanner("banner-mem-inst-conflict", "Standing Instructions", false, () => {});
    showToast("Standing instructions saved");
    await refreshState();
  } catch (err) { showToast(err.message, true); }
}));

async function triggerMemoryConsolidate(btn) {
  await withButtonBusy(btn, async () => {
    try {
      const out = await api("/api/memory/consolidate", {});
      showToast(`Consolidated memory: removed ${out.removedSlugs?.length || 0} duplicate/empty topic(s)`);
      await refreshState();
    } catch (err) { showToast(err.message, true); }
  });
}
onId("btn-consolidate-mem", "click", (e) => triggerMemoryConsolidate(e.currentTarget));
onId("btn-mem-consolidate", "click", (e) => triggerMemoryConsolidate(e.currentTarget));
onId("btn-set-consolidate-mem", "click", (e) => triggerMemoryConsolidate(e.currentTarget));

onId("btn-save-mem-index", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  try {
    const val = document.getElementById("mem-index-editor").value;
    await api("/api/memory/save-index", { content: val });
    editorSync.memIndex.dirty = false;
    editorSync.memIndex.baseline = val;
    editorSync.memIndex.remoteChanged = false;
    syncMemorySaveButtons();
    renderConflictBanner("banner-mem-index-conflict", "MEMORY.md", false, () => {});
    showToast("MEMORY.md saved");
    await refreshState();
  } catch (err) { showToast(err.message, true); }
}));

onId("btn-save-acct-mem", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  try {
    const val = document.getElementById("acct-mem-editor").value;
    await api("/api/memory/save-account", { content: val });
    editorSync.acctMem.dirty = false;
    editorSync.acctMem.baseline = val;
    editorSync.acctMem.remoteChanged = false;
    syncMemorySaveButtons();
    renderConflictBanner("banner-acct-mem-conflict", "ACCOUNT_MEMORY.md", false, () => {});
    showToast("ACCOUNT_MEMORY.md saved");
    await refreshState();
  } catch (err) { showToast(err.message, true); }
}));

onId("btn-new-topic", "click", () => {
  openDialog("dlg-topic");
});

registerFormHandler("form-topic", async () => {
  await api("/api/memory/upsert-topic", {
    topicSlug: document.getElementById("top-slug").value.trim(),
    title: document.getElementById("top-title").value.trim(),
    indexSummaryLine: document.getElementById("top-summary").value.trim(),
    markdownBody: document.getElementById("top-body").value
  });
  closeDialog("dlg-topic");
  showToast("Memory topic saved");
  await refreshState();
});

let lastBindRepoDefaultWs = "";

function openBindRepoDialog() {
  const pathInp = document.getElementById("br-path");
  const currentWs = state.workspacePath || detectedWorkspacePath || "";
  if (pathInp) {
    const curVal = pathInp.value.trim();
    if (!curVal || (lastBindRepoDefaultWs && curVal === lastBindRepoDefaultWs)) {
      pathInp.value = currentWs;
    }
    lastBindRepoDefaultWs = currentWs;
  }
  openDialog("dlg-bind-repo");
}
onId("btn-bind-repo", "click", openBindRepoDialog);
onId("btn-set-bind-repo", "click", openBindRepoDialog);

registerFormHandler("form-bind-repo", async () => {
  const localPath = document.getElementById("br-path").value.trim();
  const name = document.getElementById("br-name").value.trim();
  const defaultBranch = document.getElementById("br-branch").value.trim();
  await api("/api/repos/bind", {
    ...(state.workspacePath ? { workspacePath: state.workspacePath } : {}),
    localPath,
    ...(name ? { name } : {}),
    ...(defaultBranch ? { defaultBranch } : {})
  });
  closeDialog("dlg-bind-repo");
  document.getElementById("br-path").value = "";
  lastBindRepoDefaultWs = "";
  document.getElementById("br-name").value = "";
  document.getElementById("br-branch").value = "";
  showToast("Repository bound");
  await refreshState();
});

onId("btn-sync-prs", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  try {
    await api("/api/prs/sync", { triggerAutoFix: false }, { timeoutMs: 30000 });
    showToast("Synced PRs via gh");
    await refreshState();
  } catch (err) { showToast(err.message, true); }
}));

const themeModeEl = document.getElementById("set-theme-mode");
if (themeModeEl) {
  themeModeEl.value = getStoredThemeMode();
  themeModeEl.addEventListener("change", (e) => {
    const nextMode = e.target.value;
    const normalized = nextMode === "light" || nextMode === "dark" ? nextMode : "system";
    try {
      localStorage.setItem(THEME_MODE_STORAGE_KEY, normalized);
    } catch {}
    applyThemeMode(normalized);
  });
}

onId("btn-goto-memory-tab", "click", () => {
  const memTab = document.getElementById("tab-memory");
  if (memTab) selectTab(memTab);
});

const settingsFormEl = document.getElementById("form-settings");
if (settingsFormEl) {
  const markSettingsDirty = (e) => {
    const target = e.target;
    if (!target || target.id === "chk-show-archived" || target.id === "set-theme-mode") return;
    if (target.tagName !== "INPUT" && target.tagName !== "TEXTAREA" && target.tagName !== "SELECT") return;
    setSettingsDirty(true);
  };
  settingsFormEl.addEventListener("input", markSettingsDirty);
  settingsFormEl.addEventListener("change", markSettingsDirty);
}

onId("btn-settings-sticky-save", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  if (settingsFormEl) await executeFormSubmission(settingsFormEl);
}));

onId("btn-settings-sticky-reset", "click", () => {
  setSettingsDirty(false);
  editorSync.settings.baseline = null;
  editorSync.settings.remoteChanged = false;
  if (settingsFormEl) clearFormValidationErrors(settingsFormEl);
  if (state.config) {
    renderSettings(state.config, state.routines || [], state.snapshots || [], state.diagnostics || null);
  }
  showToast("Reverted unsaved settings changes");
});

function parseEnvVarsText(rawText) {
  const envVars = {};
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1);
      if (k) envVars[k] = v;
    }
  }
  return envVars;
}

registerFormHandler("form-settings", async () => {
  const secretRefs = document
    .getElementById("set-secret-refs")
    .value.split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const setupCmdVal = document.getElementById("set-setup-cmd").value.trim();
  const existingOverrides = state.config?.models?.roleOverrides || {};
  const nextRoleOverrides = {};
  for (const [k, v] of Object.entries(existingOverrides)) {
    if (k === "explorer" || k === "implementer" || k === "verifier" || k === "pr-fixer" || k === "pr_fixer") continue;
    const trimmed = typeof v === "string" ? v.trim() : "";
    if (trimmed && trimmed !== "inherit") nextRoleOverrides[k] = trimmed;
  }
  const uiRoleSelects = [
    ["explorer", "set-role-explorer"],
    ["implementer", "set-role-implementer"],
    ["verifier", "set-role-verifier"],
    ["pr-fixer", "set-role-pr-fixer"]
  ];
  for (const [roleKey, elId] of uiRoleSelects) {
    const val = String(document.getElementById(elId).value || "").trim();
    if (val && val !== "inherit") {
      nextRoleOverrides[roleKey] = val;
    } else if (
      Object.prototype.hasOwnProperty.call(existingOverrides, roleKey) ||
      (roleKey === "pr-fixer" && Object.prototype.hasOwnProperty.call(existingOverrides, "pr_fixer"))
    ) {
      nextRoleOverrides[roleKey] = null;
    }
  }
  await api("/api/settings/update", {
    name: document.getElementById("set-name").value.trim(),
    goal: document.getElementById("set-goal").value.trim(),
    models: {
      coordinatorModel: document.getElementById("set-coordinator-model").value,
      defaultThreadModel: document.getElementById("set-default-model").value,
      roleOverrides: nextRoleOverrides
    },
    orchestration: {
      maxConcurrentThreads: Number(document.getElementById("set-max-threads").value) || 5,
      maxNewThreadsPerDay: Number(document.getElementById("set-max-daily").value) || 200,
      idleAutoResolveDays: Number(document.getElementById("set-idle-days").value) || 7,
      defaultWorkspaceMode: document.getElementById("set-ws-mode").value,
      executionEngine: document.getElementById("set-exec-engine")?.value || "swarm",
      dispatchClaimTtlSeconds: Number(document.getElementById("set-claim-ttl")?.value) || 600,
      dispatchMatchTtlSeconds: Number(document.getElementById("set-match-ttl")?.value) || 300,
      requireApprovalBeforeSpawn: document.getElementById("set-require-approval").checked,
      autoSpawnSwarmMonitor: Boolean(document.getElementById("set-auto-swarm-monitor")?.checked)
    },
    memory: {
      maxIndexLines: Number(document.getElementById("set-max-mem-lines").value) || 200,
      maxIndexChars: Number(document.getElementById("set-max-mem-chars")?.value) || 16000,
      autoPinLibraryTokenThreshold: Number(document.getElementById("set-pin-threshold").value) || 15000,
      embeddingProvider: document.getElementById("set-emb-provider").value,
      cloudEmbeddingModel: document.getElementById("set-cloud-model").value,
      contextualHeaderMode: document.getElementById("set-header-mode").value,
      cloudPaidTierConfirmed: document.getElementById("set-paid-tier").checked
    },
    environment: {
      sandboxMode: document.getElementById("set-sandbox-mode").value,
      networkPolicy: document.getElementById("set-network-policy").value,
      setupCommand: setupCmdVal || null,
      envVars: parseEnvVarsText(document.getElementById("set-env-vars").value),
      secretRefs
    }
  });
  setSettingsDirty(false);
  editorSync.settings.baseline = null;
  editorSync.settings.remoteChanged = false;
  renderConflictBanner("banner-settings-conflict", "Project settings", false, () => {});
  showToast("Settings saved");
  await refreshState();
});

async function refreshDiagnosticsAction(btn) {
  await withButtonBusy(btn, async () => {
    try {
      const diag = await api("/api/diagnostics?force=1");
      state.diagnostics = diag;
      renderDiagnosticsSections(diag);
      showToast("Runtime diagnostics refreshed");
    } catch (err) { showToast(err.message, true); }
  });
}
onId("btn-refresh-diagnostics", "click", (e) => refreshDiagnosticsAction(e.currentTarget));
onId("btn-refresh-diag", "click", (e) => refreshDiagnosticsAction(e.currentTarget));

onId("btn-save-visibility", "click", (e) => withButtonBusy(e.currentTarget, async () => {
  try {
    await api("/api/settings/update", {
      sharing: {
        ...(state.config?.sharing || {}),
        visibility: document.getElementById("set-visibility").value
      }
    });
    showToast("Project visibility updated");
    await refreshState();
  } catch (err) { showToast(err.message, true); }
}));

registerFormHandler("form-add-member", async () => {
  const principal = document.getElementById("mem-principal").value.trim();
  const role = document.getElementById("mem-role").value;
  const existing = Array.isArray(state.config?.sharing?.members) ? [...state.config.sharing.members] : [];
  const idx = existing.findIndex((m) => m.principal === principal);
  if (idx >= 0) existing[idx] = { principal, role };
  else existing.push({ principal, role });
  await api("/api/settings/update", {
    sharing: {
      ...(state.config?.sharing || {}),
      members: existing
    }
  });
  document.getElementById("mem-principal").value = "";
  showToast(`Updated member ${principal} (${role})`);
  await refreshState();
});

onId("chk-feed-only", "change", () => {
  if (state.initialized && state.config) {
    renderSettings(state.config, state.routines || [], state.snapshots || [], state.diagnostics || null);
  }
});

onId("btn-new-routine", "click", () => {
  document.getElementById("dlg-rt-title").textContent = "Add Scheduled Cron Routine";
  document.getElementById("rt-id").value = "";
  document.getElementById("rt-name").value = "";
  document.getElementById("rt-cron").value = "0 9 * * 1-5";
  document.getElementById("rt-role").value = "explorer";
  document.getElementById("rt-ws-mode").value = "share";
  document.getElementById("rt-enabled").checked = true;
  document.getElementById("rt-prompt").value = "";
  openDialog("dlg-routine");
});

registerFormHandler("form-routine", async () => {
  const rid = document.getElementById("rt-id")?.value?.trim() || "";
  await api("/api/routines/upsert", {
    ...(rid ? { routineId: rid } : {}),
    name: document.getElementById("rt-name").value.trim(),
    cronExpr: document.getElementById("rt-cron").value.trim(),
    targetRole: document.getElementById("rt-role").value,
    workspaceMode: document.getElementById("rt-ws-mode")?.value || "share",
    enabled: document.getElementById("rt-enabled") ? document.getElementById("rt-enabled").checked : true,
    prompt: document.getElementById("rt-prompt").value.trim()
  });
  document.getElementById("rt-id").value = "";
  closeDialog("dlg-routine");
  showToast("Routine saved");
  await refreshState();
});

onId("btn-new-snapshot", "click", () => {
  const convInput = document.getElementById("snap-conv-id");
  if (convInput && !convInput.value.trim()) {
    convInput.value = state.config?.coordinatorConversationId || HOST_CONVERSATION_ID || "";
  }
  openDialog("dlg-snapshot");
});

registerFormHandler("form-snapshot", async () => {
  const convId = document.getElementById("snap-conv-id").value.trim();
  const title = document.getElementById("snap-title").value.trim();
  const publishToFeed = Boolean(document.getElementById("snap-publish-feed")?.checked);
  await api("/api/snapshots/create", {
    conversationId: convId,
    ...(title ? { title } : {}),
    publishToFeed
  });
  closeDialog("dlg-snapshot");
  showToast("Point-in-time snapshot created");
  await refreshState();
});

// ---------- Short-Lived Versioned HTTP Polling & UI Asset Hot-Reload ----------
let reloadProbeInFlight = false;
function reloadPageSafely(reason = "hot-reload") {
  if (reloadProbeInFlight) return;
  reloadProbeInFlight = true;
  const isAuth = reason === "auth";
  const fallbackMsg = isAuth
    ? "Project Hub session expired — reopen the panel to reconnect."
    : "Project Hub UI updated — reopen the panel to load the latest version.";
  fetchWithTimeout("/ui.html", { cache: "no-store" }, 4000)
    .then((res) => {
      if (res.ok) {
        try { window.location.reload(); } catch {}
      } else {
        showToast(fallbackMsg, isAuth);
      }
    })
    .catch(() => {
      if (isAuth) showToast(fallbackMsg, true);
    })
    .finally(() => {
      reloadProbeInFlight = false;
    });
}

function checkUiAssetHotReload(nextMtime) {
  const m = Number(nextMtime || 0);
  if (!m) return;
  if (!loadedUiAssetMtimeMs) {
    loadedUiAssetMtimeMs = m;
    return;
  }
  if (m > loadedUiAssetMtimeMs) {
    loadedUiAssetMtimeMs = m;
    reloadPageSafely("hot-reload");
  }
}

const pinnedUrlWs = (new URLSearchParams(window.location.search).get("workspacePath") || "").trim() || null;
const SSE_STABLE_LIFETIME_MS = 10000;
const SSE_EVICTED_BACKOFF_MS = 30000;
let sseAbortController = null;
let sseConnected = false;
let sseConnectedAt = 0;
let sseReconnectTimer = null;
let sseReconnectDelayMs = 1000;
let sseTargetWorkspacePath = pinnedUrlWs;
let sseGeneration = 0;
let lastSseEventAt = 0;
let lastSafetyPollAt = 0;

function closeStateSse() {
  sseGeneration += 1;
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (sseAbortController) {
    try { sseAbortController.abort(); } catch {}
    sseAbortController = null;
  }
  sseConnected = false;
  sseConnectedAt = 0;
}

function applySnapshotData(data) {
  if (!data || typeof data !== "object") return;
  if (data.version) {
    lastSeenVersion = String(data.version);
  }
  checkUiAssetHotReload(data.uiAssetMtimeMs);
  if (data.unchanged) {
    if (!initialLoadSettled) {
      initialLoadSettled = true;
      renderAll();
    }
    return;
  }
  state = data;
  initialLoadSettled = true;
  renderAll();
}

function dispatchSseFrame(eventName, dataLines, onEvicted) {
  const eventType = eventName || "message";
  const payload = Array.isArray(dataLines) ? dataLines.join("\n") : "";
  if (eventType === "evicted") {
    let retryAfterMs = SSE_EVICTED_BACKOFF_MS;
    if (payload) {
      try {
        const parsed = JSON.parse(payload);
        const rawRetry = Number(parsed && parsed.retryAfterMs);
        if (Number.isFinite(rawRetry) && rawRetry > retryAfterMs) {
          retryAfterMs = rawRetry;
        }
      } catch {}
    }
    if (typeof onEvicted === "function") {
      onEvicted(retryAfterMs);
    }
    return;
  }
  if (!dataLines || dataLines.length === 0) return;
  if (eventType === "snapshot") {
    sseConnected = true;
    lastSseEventAt = Date.now();
    if (sseConnectedAt > 0 && lastSseEventAt - sseConnectedAt >= SSE_STABLE_LIFETIME_MS) {
      sseReconnectDelayMs = 1000;
    }
    try {
      const snap = JSON.parse(payload);
      applySnapshotData(snap);
    } catch {}
  }
}

function scheduleSseReconnect(gen, controller, opts) {
  if (gen !== sseGeneration) return;
  sseConnected = false;
  const livedMs = sseConnectedAt > 0 ? Date.now() - sseConnectedAt : 0;
  sseConnectedAt = 0;
  if (sseAbortController === controller) {
    sseAbortController = null;
  }
  const minDelayMs = opts && Number(opts.minDelayMs) > 0 ? Number(opts.minDelayMs) : 0;
  let delay;
  if (minDelayMs > 0) {
    delay = Math.max(sseReconnectDelayMs, minDelayMs);
    sseReconnectDelayMs = Math.min(Math.max(sseReconnectDelayMs * 2, minDelayMs), 60000);
  } else {
    if (livedMs >= SSE_STABLE_LIFETIME_MS) {
      sseReconnectDelayMs = 1000;
    }
    delay = sseReconnectDelayMs;
    sseReconnectDelayMs = Math.min(sseReconnectDelayMs * 2, 15000);
  }
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = null;
    if (gen !== sseGeneration) return;
    if (document.visibilityState === "hidden") return;
    connectStateSse(sseTargetWorkspacePath);
  }, delay);
}

async function openStateSseStream(url, controller, gen, authRetried) {
  try {
    const headers = { Accept: "text/event-stream" };
    if (sidecarToken) {
      headers["X-Sidecar-Token"] = sidecarToken;
    }
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: controller.signal,
      cache: "no-store"
    });
    if (gen !== sseGeneration || controller.signal.aborted) return;

    if (res.status === 401) {
      const refreshed = await refreshSidecarToken();
      if (gen !== sseGeneration || controller.signal.aborted) return;
      if (refreshed && !authRetried) {
        return await openStateSseStream(url, controller, gen, true);
      }
      scheduleSseReconnect(gen, controller);
      return;
    }

    if (!res.ok || !res.body || typeof res.body.getReader !== "function") {
      scheduleSseReconnect(gen, controller);
      return;
    }

    sseConnected = true;
    sseConnectedAt = Date.now();
    lastSseEventAt = sseConnectedAt;

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let eventName = "";
    let dataLines = [];
    let serverRetryMs = 0;
    let evictedRetryMs = 0;

    const processLine = (line) => {
      if (line === "") {
        dispatchSseFrame(eventName, dataLines, (retryAfterMs) => {
          evictedRetryMs = Math.max(evictedRetryMs, SSE_EVICTED_BACKOFF_MS, retryAfterMs || 0, serverRetryMs || 0);
        });
        eventName = "";
        dataLines = [];
        return;
      }
      if (line.startsWith(":")) {
        lastSseEventAt = Date.now();
        if (sseConnectedAt > 0 && lastSseEventAt - sseConnectedAt >= SSE_STABLE_LIFETIME_MS) {
          sseReconnectDelayMs = 1000;
        }
        return;
      }
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let val = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "event") {
        eventName = val;
      } else if (field === "data") {
        dataLines.push(val);
      } else if (field === "retry") {
        const parsedRetry = Number.parseInt(val, 10);
        if (Number.isFinite(parsedRetry) && parsedRetry >= 1000) {
          serverRetryMs = parsedRetry;
        }
      }
    };

    try {
      while (gen === sseGeneration && !controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (gen !== sseGeneration || controller.signal.aborted) break;
        if (done) {
          const tail = decoder.decode();
          if (tail) buffer += tail;
          if (buffer) {
            const normalizedTail = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
            for (const line of normalizedTail.split("\n")) {
              processLine(line);
            }
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const holdTrailingCr = buffer.endsWith("\r");
        let chunkText = holdTrailingCr ? buffer.slice(0, -1) : buffer;
        chunkText = chunkText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const lines = chunkText.split("\n");
        const remainder = lines.pop();
        buffer = (remainder || "") + (holdTrailingCr ? "\r" : "");
        for (const line of lines) {
          processLine(line);
        }
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }

    if (gen === sseGeneration && !controller.signal.aborted) {
      scheduleSseReconnect(gen, controller, evictedRetryMs > 0 ? { minDelayMs: evictedRetryMs } : undefined);
    }
  } catch {
    if (gen === sseGeneration && !controller.signal.aborted) {
      scheduleSseReconnect(gen, controller);
    }
  }
}

function connectStateSse(targetWs) {
  if (typeof fetch !== "function" || typeof AbortController !== "function") return;
  closeStateSse();
  const gen = sseGeneration;
  const wsParam = targetWs !== undefined ? targetWs : pinnedUrlWs;
  sseTargetWorkspacePath = wsParam || null;
  const qs = new URLSearchParams();
  if (wsParam) qs.set("workspacePath", wsParam);
  const url = qs.toString() ? `/api/events?${qs.toString()}` : "/api/events";
  const controller = new AbortController();
  sseAbortController = controller;
  void openStateSseStream(url, controller, gen, false);
}

async function refreshState(incremental) {
  if (incremental && pollInFlight) return;
  if (incremental) pollInFlight = true;
  try {
    const qs = new URLSearchParams();
    if (incremental && lastSeenVersion) qs.set("sinceVersion", lastSeenVersion);
    if (pinnedUrlWs) qs.set("workspacePath", pinnedUrlWs);
    const pathWithQuery = qs.toString() ? `/api/state?${qs.toString()}` : "/api/state";
    const data = await api(pathWithQuery);
    applySnapshotData(data);
  } catch (err) {
    if (!incremental) showToast(err.message, true);
  } finally {
    if (incremental) pollInFlight = false;
  }
}

// Conditional 1s elapsed-time ticker: runs ONLY while [data-working-since] elements are mounted & visible
let workingTimerId = null;

function stopWorkingTimer() {
  if (workingTimerId !== null) {
    clearInterval(workingTimerId);
    workingTimerId = null;
  }
}

function tickWorkingTimers() {
  if (document.visibilityState === "hidden") {
    stopWorkingTimer();
    return;
  }
  const els = document.querySelectorAll("[data-working-since]");
  if (els.length === 0) {
    stopWorkingTimer();
    return;
  }
  const nowMs = Date.now();
  for (const el of els) {
    const ts = Number(el.getAttribute("data-working-since"));
    if (!Number.isFinite(ts)) continue;
    const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
    el.textContent = `Running ${formatElapsedSeconds(sec)}`;
  }
}

function syncWorkingTimer() {
  if (document.visibilityState === "hidden") {
    stopWorkingTimer();
    return;
  }
  const hasWorking = document.querySelector("[data-working-since]") !== null;
  if (hasWorking) {
    if (workingTimerId === null) {
      workingTimerId = setInterval(tickWorkingTimers, 1000);
    }
  } else {
    stopWorkingTimer();
  }
}

// Mark UI module fully initialized only after all synchronous top-level setup succeeds
window.__AGY_PROJECT_HUB_BOOTED__ = true;

// Defer first renderAll() until initial refreshState(false) settles so #initial-loading prevents Welcome Card CLS flicker
refreshState(false)
  .catch(() => {})
  .finally(() => {
    if (!initialLoadSettled) {
      initialLoadSettled = true;
      renderAll();
    }
    if (!sseAbortController) connectStateSse(pinnedUrlWs);
  });

// Fallback polling: 1.5s when SSE is unavailable/disconnected; slow 15s safety check while SSE is live
setInterval(() => {
  if (document.visibilityState === "hidden") return;
  const nowMs = Date.now();
  if (sseConnected) {
    if (nowMs - Math.max(lastSseEventAt, lastSafetyPollAt) < 15000) return;
    lastSafetyPollAt = nowMs;
  }
  refreshState(true).catch(() => {});
}, 1500);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (!sseConnected && !sseAbortController) {
      connectStateSse(sseTargetWorkspacePath);
    }
    if (!sseConnected) {
      refreshState(true).catch(() => {});
    }
    tickWorkingTimers();
    syncWorkingTimer();
  } else {
    stopWorkingTimer();
  }
});

window.addEventListener("pagehide", closeStateSse);
window.addEventListener("pagehide", stopWorkingTimer);
window.addEventListener("pageshow", (e) => {
  if (e.persisted) {
    if (!sseConnected && !sseAbortController) {
      connectStateSse(sseTargetWorkspacePath);
    }
    refreshState(true).catch(() => {});
    syncWorkingTimer();
  }
});
