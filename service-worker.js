'use strict';

// Session rules used solely for sidebar (non-tab, tabId = -1) sub-frames.
// Regular Edge browser tabs (tabId >= 0) keep all original headers & user agent intact.
const HEADER_RULE_ID = 1001;
const UA_RULE_ID = 1002;
const PREFS_KEY = 'pane.prefs.v1';
const PENDING_URL_KEY = 'pane.pendingUrl';
const QUEUE_KEY = 'pane.autoQueue.v1';
const OFFSCREEN_URL = 'offscreen.html';
const MAX_QUEUE_ITEMS = 20;
const MAX_ERROR_LOG = 12;
const MAX_SENT_URLS = 100; // send-once dedupe history
const CLAIM_TTL_MS = 12000;
const POLL_FAST_MS = 800;
const POLL_SLOW_MS = 2500;
const POLL_BACKOFF_MS = 5000;

const STRIP_HEADERS = [
  'x-frame-options',
  'frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
];

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const NON_URL_FILE_EXTS = new Set([
  'txt', 'md', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico',
  'mp3', 'wav', 'ogg', 'mp4', 'mov', 'avi', 'mkv',
  'json', 'xml', 'yaml', 'yml', 'toml', 'csv', 'log', 'ini', 'env',
  'zip', 'rar', 'tar', 'gz', '7z', 'exe', 'dmg', 'pkg', 'msi',
  'py', 'js', 'ts', 'jsx', 'tsx', 'java', 'cpp', 'css', 'html', 'sql', 'sh',
]);

const BARE_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.([a-z]{2,24})(?::\d{2,5})?(?:[/?#][^\s]*)?$/i;

function isLikelyUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      return h === 'localhost' || h.includes('.') || /^\[[\da-f:]+\]$/i.test(h);
    } catch {
      return false;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z0-9.-]+:\d{2,5}(?:[/?#]|$)/i.test(trimmed)) {
    return false;
  }
  if (trimmed.includes('@') && !/[/?#]/.test(trimmed)) return false;
  if (trimmed.split(/[/?#]/)[0].includes('@')) return false;
  if (/^www\./i.test(trimmed)) {
    try {
      const u = new URL('https://' + trimmed);
      return u.hostname.split('.').length >= 3;
    } catch {
      return false;
    }
  }
  const match = trimmed.match(BARE_DOMAIN_RE);
  if (!match) return false;
  const tld = match[1].toLowerCase();
  if (!/[/?#:]/.test(trimmed) && NON_URL_FILE_EXTS.has(tld)) return false;
  return true;
}

function normalizeHost(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0]
    .split('?')[0]
    .split('#')[0]
    .split(':')[0]
    .trim();
}

function getBlockedReasonForUrl(url, prefs) {
  const kws = Array.isArray(prefs.pasteBlockKeywords) ? prefs.pasteBlockKeywords : [];
  const low = String(url || '').toLowerCase();
  for (const kw of kws) {
    const clean = String(kw || '').trim().toLowerCase();
    if (clean && low.includes(clean)) return `“${kw}”`;
  }
  const sites = Array.isArray(prefs.pasteBlockSites) ? prefs.pasteBlockSites : [];
  const host = normalizeHost(url);
  for (const pat of sites) {
    const p = normalizeHost(pat);
    if (p && (host === p || host.endsWith('.' + p))) return p;
  }
  return null;
}

function emitToast(text) {
  chrome.runtime
    .sendMessage({ type: 'pane:show-toast', text: String(text || '').slice(0, 96) })
    .catch(() => {});
}

// ── Prefs & Queue State ──────────────────────────────────────────────────────
async function getPrefs() {
  try {
    const data = await chrome.storage.local.get(PREFS_KEY);
    return data[PREFS_KEY] && typeof data[PREFS_KEY] === 'object' ? data[PREFS_KEY] : {};
  } catch {
    return {};
  }
}

const DEFAULT_QUEUE = {
  items: [],
  paused: false,
  status: 'idle', // 'idle' | 'watching' | 'waiting' | 'sending' | 'paused' | 'error'
  statusText: '',
  waitSeconds: 0,
  lastSentUrl: '',
  lastSentAt: 0,
  sentUrls: [], // [{ url, ts }] — auto-sent link history for send-once dedupe
  forceSendId: '',
  lastError: null, // { code, message, url, ts }
  errorLog: [], // last MAX_ERROR_LOG entries
  updatedAt: 0,
};

let queueState = { ...DEFAULT_QUEUE };
const claims = new Map(); // itemId -> { claimedBy, claimedAt }
let queueInitPromise = null;

async function ensureQueueLoaded() {
  if (!queueInitPromise) {
    queueInitPromise = chrome.storage.local
      .get(QUEUE_KEY)
      .then((data) => {
        const stored = data && data[QUEUE_KEY];
        if (stored && typeof stored === 'object') {
          queueState = {
            ...DEFAULT_QUEUE,
            ...stored,
            items: Array.isArray(stored.items) ? stored.items : [],
            errorLog: Array.isArray(stored.errorLog) ? stored.errorLog.slice(0, MAX_ERROR_LOG) : [],
            sentUrls: Array.isArray(stored.sentUrls) ? stored.sentUrls.slice(-MAX_SENT_URLS) : [],
          };
        }
      })
      .catch(() => {});
  }
  await queueInitPromise;
}

async function persistQueue() {
  queueState.updatedAt = Date.now();
  try {
    await chrome.storage.local.set({ [QUEUE_KEY]: queueState });
  } catch (err) {
    console.warn('SJ Co-Pilot queue persist failed:', err);
  }
}

function recordError(code, message, url = '', options = {}) {
  const entry = {
    id: 'e_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
    code: String(code || 'unknown_error'),
    message: String(message || 'Copy / paste error').slice(0, 140),
    url: url ? String(url).slice(0, 260) : '',
    ts: Date.now(),
  };
  queueState.lastError = entry;
  // Deduplicate identical consecutive error code within 15s to prevent log flooding
  const prev = queueState.errorLog[0];
  if (!prev || prev.code !== entry.code || prev.url !== entry.url || entry.ts - prev.ts > 15000) {
    queueState.errorLog.unshift(entry);
    if (queueState.errorLog.length > MAX_ERROR_LOG) {
      queueState.errorLog = queueState.errorLog.slice(0, MAX_ERROR_LOG);
    }
  }
  if (!options.silent) {
    queueState.status = 'error';
    queueState.statusText = entry.message;
    queueState.waitSeconds = 0;
  }
  if (options.toast) emitToast(options.toast);
  return entry;
}

function makeItemId() {
  return 'q_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

async function enqueueUrlFromClipboard(rawText, prefs) {
  await ensureQueueLoaded();
  const url = String(rawText || '').trim();
  if (!isLikelyUrl(url)) return { added: false, reason: 'not-url' };

  const blocked = getBlockedReasonForUrl(url, prefs);
  if (blocked) {
    recordError('blocked', `Skipped blocked link (${blocked})`, url, {
      silent: true,
      toast: `Auto-detect skipped (${blocked})`,
    });
    await persistQueue();
    return { added: false, reason: 'blocked' };
  }

  if (queueState.items.some((item) => item.url === url)) {
    return { added: false, reason: 'dup-queue' };
  }

  // Send-once option: skip links that were already auto-sent once
  if (
    prefs.sendOnceOnly !== false &&
    Array.isArray(queueState.sentUrls) &&
    queueState.sentUrls.some((s) => s && s.url === url)
  ) {
    emitToast(`Already sent (${normalizeHost(url) || 'link'}) — skipped`);
    return { added: false, reason: 'dup-sent' };
  }

  if (queueState.items.length >= MAX_QUEUE_ITEMS) {
    recordError('queue_full', `Link queue full (${MAX_QUEUE_ITEMS} max)`, url, {
      silent: false,
      toast: `Queue full (${MAX_QUEUE_ITEMS} max)`,
    });
    await persistQueue();
    return { added: false, reason: 'full' };
  }

  const item = {
    id: makeItemId(),
    url,
    host: normalizeHost(url) || url.slice(0, 28),
    addedAt: Date.now(),
    failed: false,
    attempts: 0,
    error: '',
  };
  queueState.items.push(item);
  queueState.lastError = null;
  if (queueState.paused) {
    queueState.status = 'paused';
    queueState.statusText = `Paused · ${queueState.items.length} queued`;
  } else {
    queueState.status = 'waiting';
    queueState.statusText = `Queued ${item.host}`;
    queueState.waitSeconds = 0;
  }
  await persistQueue();
  emitToast(
    queueState.items.length > 1
      ? `Queued link #${queueState.items.length} (${item.host})`
      : `Detected link (${item.host})`
  );
  return { added: true, item };
}

// ── Self-Healing Offscreen Clipboard Watcher with Backoff ────────────────────
const sidebarPorts = new Set();
let pollTimeout = null;
let watchingActive = false;
let baselineSeeded = false;
let lastClipboardRaw = '';
let offscreenLock = null;
let pollInFlight = false;
let consecutivePollErrors = 0;
let lastLoggedPollCode = '';

async function hasOffscreenDoc() {
  if (!chrome.offscreen) return false;
  if (typeof chrome.runtime.getContexts === 'function') {
    try {
      const ctxs = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
      });
      return ctxs.length > 0;
    } catch {
      // fall through
    }
  }
  if (typeof chrome.offscreen.hasDocument === 'function') {
    try {
      return await chrome.offscreen.hasDocument();
    } catch {
      return false;
    }
  }
  return false;
}

async function ensureOffscreen() {
  if (!chrome.offscreen || !chrome.offscreen.createDocument) {
    return { ok: false, code: 'offscreen_unavailable', error: 'Offscreen API unavailable in this browser.' };
  }
  if (await hasOffscreenDoc()) return { ok: true };
  if (!offscreenLock) {
    offscreenLock = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ['CLIPBOARD'],
        justification: 'Detect newly copied URLs for auto-paste and send into SJ Co-Pilot AI chat bars.',
      })
      .then(() => ({ ok: true }))
      .catch((err) => {
        const msg = String(err && err.message ? err.message : err);
        console.warn('SJ Co-Pilot offscreen creation failed:', msg);
        return { ok: false, code: 'offscreen_create_failed', error: msg };
      })
      .finally(() => {
        offscreenLock = null;
      });
  }
  return offscreenLock;
}

async function closeOffscreen() {
  if (!chrome.offscreen || !chrome.offscreen.closeDocument) return;
  try {
    if (await hasOffscreenDoc()) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // ignore
  }
}

async function readClipboardOffscreen(allowHeal = true) {
  const ready = await ensureOffscreen();
  if (!ready.ok) return { ok: false, text: '', code: ready.code, error: ready.error };
  try {
    const resp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'clipboard:read',
    });
    if (resp && resp.ok) {
      return { ok: true, text: String(resp.text || '') };
    }
    return {
      ok: false,
      text: '',
      code: (resp && resp.code) || 'clipboard_permission',
      error: (resp && resp.error) || 'Could not read clipboard.',
    };
  } catch (err) {
    // Self-heal once if offscreen document died mid-session
    if (allowHeal) {
      await closeOffscreen();
      return readClipboardOffscreen(false);
    }
    return {
      ok: false,
      text: '',
      code: 'offscreen_disconnected',
      error: String(err && err.message ? err.message : err),
    };
  }
}

function scheduleNextPoll() {
  if (pollTimeout) {
    clearTimeout(pollTimeout);
    pollTimeout = null;
  }
  if (!watchingActive || sidebarPorts.size === 0) return;
  const delay =
    consecutivePollErrors >= 5
      ? POLL_BACKOFF_MS
      : consecutivePollErrors >= 2
        ? POLL_SLOW_MS
        : POLL_FAST_MS;
  pollTimeout = setTimeout(pollClipboardOnce, delay);
}

async function pollClipboardOnce() {
  if (!watchingActive || pollInFlight || sidebarPorts.size === 0) return;
  pollInFlight = true;
  try {
    const prefs = await getPrefs();
    if (!prefs.autoWatchClipboard) {
      await stopClipboardWatcher();
      return;
    }
    const res = await readClipboardOffscreen(true);
    if (!res.ok) {
      consecutivePollErrors += 1;
      if (consecutivePollErrors >= 3 && lastLoggedPollCode !== res.code) {
        lastLoggedPollCode = res.code || 'clipboard_error';
        await ensureQueueLoaded();
        const friendly =
          res.code === 'clipboard_permission'
            ? 'Clipboard blocked — reload & allow permission'
            : res.code === 'offscreen_unavailable'
              ? 'Background clipboard unsupported — click sidebar'
              : 'Clipboard reader error — retrying…';
        recordError(res.code || 'clipboard_error', friendly, '', {
          silent: queueState.items.length > 0 && queueState.status === 'sending',
          toast: friendly,
        });
        await persistQueue();
      }
      return;
    }

    // Recovered from a prior poll error!
    if (consecutivePollErrors > 0) {
      consecutivePollErrors = 0;
      lastLoggedPollCode = '';
      await ensureQueueLoaded();
      if (queueState.status === 'error' && (!queueState.lastError || /clipboard|offscreen/i.test(queueState.lastError.code))) {
        queueState.lastError = null;
        queueState.status = queueState.paused
          ? 'paused'
          : queueState.items.length > 0
            ? 'waiting'
            : 'watching';
        queueState.statusText = queueState.paused
          ? 'Paused'
          : queueState.items.length > 0
            ? `Queued ${queueState.items[0].host}`
            : 'Watching clipboard for links';
        await persistQueue();
      }
    }

    const raw = res.text;
    if (!baselineSeeded) {
      lastClipboardRaw = raw;
      baselineSeeded = true;
      return;
    }
    if (raw === lastClipboardRaw) return;
    lastClipboardRaw = raw;
    await enqueueUrlFromClipboard(raw, prefs);
  } catch (err) {
    consecutivePollErrors += 1;
    console.warn('SJ Co-Pilot clipboard poll error:', err);
  } finally {
    pollInFlight = false;
    scheduleNextPoll();
  }
}

async function startClipboardWatcher() {
  if (watchingActive) return;
  watchingActive = true;
  baselineSeeded = false;
  consecutivePollErrors = 0;
  lastLoggedPollCode = '';
  await ensureQueueLoaded();
  if (!queueState.paused && queueState.items.length === 0) {
    queueState.status = 'watching';
    queueState.statusText = 'Watching clipboard for links';
    await persistQueue();
  }
  pollClipboardOnce();
}

async function stopClipboardWatcher() {
  watchingActive = false;
  if (pollTimeout) {
    clearTimeout(pollTimeout);
    pollTimeout = null;
  }
  baselineSeeded = false;
  lastClipboardRaw = '';
  consecutivePollErrors = 0;
  lastLoggedPollCode = '';
  await closeOffscreen();
  await ensureQueueLoaded();
  if (queueState.items.length === 0 && queueState.status !== 'idle' && queueState.status !== 'error') {
    queueState.status = 'idle';
    queueState.statusText = '';
    queueState.waitSeconds = 0;
    await persistQueue();
  }
}

async function syncClipboardWatcher() {
  const prefs = await getPrefs();
  if (prefs.autoWatchClipboard && sidebarPorts.size > 0) {
    await startClipboardWatcher();
  } else {
    await stopClipboardWatcher();
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'pane-sidebar-alive') return;
  sidebarPorts.add(port);
  syncClipboardWatcher();
  port.onDisconnect.addListener(() => {
    sidebarPorts.delete(port);
    if (sidebarPorts.size === 0) {
      stopClipboardWatcher();
    }
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[PREFS_KEY]) {
    syncClipboardWatcher();
  }
});

// ── DNR Frame Unblock & User-Agent Rules ─────────────────────────────────────
async function applyHeaderRule(enabled) {
  try {
    if (!enabled) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [HEADER_RULE_ID],
      });
      return { ok: true, enabled: false };
    }

    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [HEADER_RULE_ID],
      addRules: [
        {
          id: HEADER_RULE_ID,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            responseHeaders: STRIP_HEADERS.map((header) => ({
              header,
              operation: 'remove',
            })),
          },
          condition: {
            urlFilter: '*',
            resourceTypes: ['sub_frame'],
            tabIds: [chrome.tabs.TAB_ID_NONE],
          },
        },
      ],
    });
    return { ok: true, enabled: true };
  } catch (err) {
    console.warn('SJ Co-Pilot DNR header rule update failed:', err);
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

async function applyUserAgentRule(mode) {
  try {
    if (mode !== 'mobile' && mode !== 'desktop') {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [UA_RULE_ID],
      });
      return { ok: true, mode: 'auto' };
    }

    const ua = mode === 'mobile' ? MOBILE_UA : DESKTOP_UA;
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [UA_RULE_ID],
      addRules: [
        {
          id: UA_RULE_ID,
          priority: 2,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'user-agent', operation: 'set', value: ua },
            ],
          },
          condition: {
            urlFilter: '*',
            resourceTypes: ['sub_frame'],
            tabIds: [chrome.tabs.TAB_ID_NONE],
          },
        },
      ],
    });
    return { ok: true, mode };
  } catch (err) {
    console.warn('SJ Co-Pilot DNR UA rule update failed:', err);
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

async function syncAllRules() {
  const prefs = await getPrefs();
  const unblock = typeof prefs.unblockEnabled === 'boolean' ? prefs.unblockEnabled : true;
  const uaMode = prefs.uaMode || 'auto';
  const [h, u] = await Promise.all([applyHeaderRule(unblock), applyUserAgentRule(uaMode)]);
  return { ok: h.ok && u.ok, unblockEnabled: unblock, uaMode };
}

async function setupContextMenus() {
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: 'pane-open-page',
      title: 'Open this page in SJ Co-Pilot',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: 'pane-open-link',
      title: 'Open link in SJ Co-Pilot',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: 'pane-search-selection',
      title: 'Search "%s" in SJ Co-Pilot',
      contexts: ['selection'],
    });
  } catch (err) {
    console.warn('SJ Co-Pilot context menu setup failed:', err);
  }
}

async function enableSidePanelBehavior() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.warn('sidePanel.setPanelBehavior failed:', err);
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  await enableSidePanelBehavior();
  await setupContextMenus();
  await syncAllRules();
});

chrome.runtime.onStartup.addListener(async () => {
  await enableSidePanelBehavior();
  await syncAllRules();
});

syncAllRules();

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const windowId = tab ? tab.windowId : undefined;
  let targetUrl = '';

  if (info.menuItemId === 'pane-open-link' && info.linkUrl) {
    targetUrl = info.linkUrl;
  } else if (info.menuItemId === 'pane-open-page' && (info.pageUrl || (tab && tab.url))) {
    targetUrl = info.pageUrl || tab.url;
  } else if (info.menuItemId === 'pane-search-selection' && info.selectionText) {
    const prefs = await getPrefs();
    const q = encodeURIComponent(info.selectionText.trim());
    const engine = prefs.searchEngine || 'bing';
    targetUrl =
      engine === 'google'
        ? `https://www.google.com/search?q=${q}`
        : engine === 'duckduckgo'
          ? `https://duckduckgo.com/?q=${q}`
          : engine === 'wikipedia'
            ? `https://en.wikipedia.org/w/index.php?search=${q}`
            : `https://www.bing.com/search?q=${q}`;
  }

  if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
    if (typeof windowId === 'number' && chrome.sidePanel && chrome.sidePanel.open) {
      chrome.sidePanel.open({ windowId }).catch(() => {});
    }
    try {
      await chrome.storage.session.set({
        [PENDING_URL_KEY]: { url: targetUrl, ts: Date.now() },
      });
    } catch {
      // ignore
    }
    chrome.runtime.sendMessage({ type: 'pane:open-url', url: targetUrl }).catch(() => {});
  }
});

// ── Runtime Message Router ───────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.target === 'offscreen') return false;

  if (msg.type === 'pane:is-sidebar-frame') {
    const isSidebar = !sender.tab || sender.tab.id === chrome.tabs.TAB_ID_NONE;
    if (!isSidebar) {
      sendResponse({ isSidebar: false });
      return false;
    }
    getPrefs().then((prefs) => {
      sendResponse({
        isSidebar: true,
        pasteAutoGoChat: Boolean(prefs.pasteAutoGoChat),
        autoWatchClipboard: Boolean(prefs.autoWatchClipboard),
        autoWaitAiReady: typeof prefs.autoWaitAiReady === 'boolean' ? prefs.autoWaitAiReady : true,
        pasteBlockAction: prefs.pasteBlockAction === 'block' ? 'block' : 'skip',
        blockCopyOnBlocked: Boolean(prefs.blockCopyOnBlocked),
        pasteBlockSites: Array.isArray(prefs.pasteBlockSites) ? prefs.pasteBlockSites : [],
        pasteBlockKeywords: Array.isArray(prefs.pasteBlockKeywords) ? prefs.pasteBlockKeywords : [],
      });
    });
    return true;
  }

  if (msg.type === 'pane:content-toast' && msg.text) {
    emitToast(msg.text);
    sendResponse({ ok: true });
    return false;
  }

  // Fallback sample endpoint from sidepanel focus handler when offscreen is unavailable
  if (msg.type === 'pane:clipboard-sample' && typeof msg.text === 'string') {
    (async () => {
      const prefs = await getPrefs();
      if (!prefs.autoWatchClipboard) return sendResponse({ ok: false });
      if (!baselineSeeded) {
        lastClipboardRaw = msg.text;
        baselineSeeded = true;
        return sendResponse({ ok: true, seeded: true });
      }
      if (msg.text === lastClipboardRaw) return sendResponse({ ok: true, unchanged: true });
      lastClipboardRaw = msg.text;
      const result = await enqueueUrlFromClipboard(msg.text, prefs);
      sendResponse({ ok: true, ...result });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-claim' && msg.itemId) {
    (async () => {
      await ensureQueueLoaded();
      const head = queueState.items[0];
      if (!head || head.id !== msg.itemId || queueState.paused || head.failed) {
        return sendResponse({ granted: false });
      }
      const now = Date.now();
      const claimKey = String(msg.frameId || sender.frameId || '0') + ':' + String(msg.frameUrl || '');
      const existing = claims.get(msg.itemId);
      if (existing && existing.claimedBy !== claimKey && now - existing.claimedAt < CLAIM_TTL_MS) {
        return sendResponse({ granted: false, busy: true });
      }
      claims.set(msg.itemId, { claimedBy: claimKey, claimedAt: now });
      sendResponse({
        granted: true,
        item: head,
        forceSend: queueState.forceSendId === head.id,
      });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-heartbeat' && msg.itemId) {
    (async () => {
      await ensureQueueLoaded();
      const existing = claims.get(msg.itemId);
      if (existing) existing.claimedAt = Date.now();
      const nextStatus =
        msg.state === 'sending' ? 'sending' : msg.state === 'error' ? 'error' : 'waiting';
      const nextText = String(msg.reason || '').slice(0, 80);
      const nextWait = Math.max(0, Number(msg.waitSeconds) || 0);
      if (
        queueState.status !== nextStatus ||
        queueState.statusText !== nextText ||
        queueState.waitSeconds !== nextWait
      ) {
        queueState.status = nextStatus;
        queueState.statusText = nextText;
        queueState.waitSeconds = nextWait;
        await persistQueue();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  // Structured error reporting from content-paste.js (never silently drops failed links!)
  if (msg.type === 'pane:queue-error' && msg.code) {
    (async () => {
      await ensureQueueLoaded();
      const itemId = msg.itemId ? String(msg.itemId) : '';
      if (itemId) claims.delete(itemId);
      const item = itemId ? queueState.items.find((i) => i.id === itemId) : null;
      if (item && msg.markFailed) {
        item.failed = true;
        item.error = String(msg.message || 'Copy / paste failed').slice(0, 120);
        item.attempts = Number(msg.attempts || item.attempts || 1);
      }
      if (queueState.forceSendId === itemId) queueState.forceSendId = '';
      recordError(msg.code, msg.message || 'Copy / paste failed', (item && item.url) || msg.url || '', {
        silent: Boolean(msg.silent),
        toast: msg.toast || (msg.markFailed ? String(msg.message || 'Auto-send failed') : ''),
      });
      await persistQueue();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-retry') {
    (async () => {
      await ensureQueueLoaded();
      const targetId = msg.itemId ? String(msg.itemId) : (queueState.items[0] && queueState.items[0].id) || '';
      const item = queueState.items.find((i) => i.id === targetId);
      if (item) {
        item.failed = false;
        item.error = '';
        item.attempts = 0;
        claims.delete(item.id);
        queueState.paused = false;
        queueState.lastError = null;
        queueState.status = 'waiting';
        queueState.statusText = `Retrying ${item.host || 'link'}…`;
        queueState.waitSeconds = 0;
      } else {
        // Also retry clipboard polling immediately if error was clipboard_permission
        consecutivePollErrors = 0;
        lastLoggedPollCode = '';
        queueState.lastError = null;
        const prefs = await getPrefs();
        queueState.status = prefs.autoWatchClipboard ? 'watching' : 'idle';
        queueState.statusText = prefs.autoWatchClipboard ? 'Watching clipboard for links' : '';
        if (prefs.autoWatchClipboard && sidebarPorts.size > 0) {
          watchingActive = true;
          pollClipboardOnce();
        }
      }
      await persistQueue();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-clear-errors') {
    (async () => {
      await ensureQueueLoaded();
      queueState.errorLog = [];
      queueState.lastError = null;
      const prefs = await getPrefs();
      if (queueState.status === 'error') {
        const hasFailed = queueState.items.some((i) => i.failed);
        if (!hasFailed) {
          queueState.status = queueState.paused
            ? 'paused'
            : queueState.items.length > 0
              ? 'waiting'
              : prefs.autoWatchClipboard
                ? 'watching'
                : 'idle';
          queueState.statusText = queueState.paused
            ? 'Paused'
            : queueState.items.length > 0
              ? `Queued ${queueState.items[0].host}`
              : prefs.autoWatchClipboard
                ? 'Watching clipboard for links'
                : '';
        }
      }
      await persistQueue();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-release' && msg.itemId) {
    claims.delete(msg.itemId);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'pane:queue-done' && msg.itemId) {
    (async () => {
      await ensureQueueLoaded();
      claims.delete(msg.itemId);
      const idx = queueState.items.findIndex((i) => i.id === msg.itemId);
      let doneItem = null;
      if (idx !== -1) {
        doneItem = queueState.items.splice(idx, 1)[0];
      }
      if (queueState.forceSendId === msg.itemId) queueState.forceSendId = '';
      if (doneItem || msg.url) {
        const sentUrl = (doneItem && doneItem.url) || String(msg.url);
        queueState.lastSentUrl = sentUrl;
        queueState.lastSentAt = Date.now();
        queueState.lastError = null;
        // Send-once: remember this URL so a second copy of it is not re-sent
        if (!Array.isArray(queueState.sentUrls)) queueState.sentUrls = [];
        queueState.sentUrls.push({ url: sentUrl, ts: Date.now() });
        if (queueState.sentUrls.length > MAX_SENT_URLS) {
          queueState.sentUrls = queueState.sentUrls.slice(-MAX_SENT_URLS);
        }
        const host = normalizeHost(sentUrl) || 'link';
        emitToast(
          queueState.items.length > 0
            ? `Sent ${host} · ${queueState.items.length} left`
            : `Auto-sent link (${host})`
        );
      }
      const prefs = await getPrefs();
      if (queueState.items.length > 0) {
        queueState.status = queueState.paused ? 'paused' : 'waiting';
        queueState.statusText = queueState.paused
          ? `Paused · ${queueState.items.length} queued`
          : 'Waiting for AI before next link…';
        queueState.waitSeconds = 0;
      } else {
        queueState.status = prefs.autoWatchClipboard ? 'watching' : 'idle';
        queueState.statusText = prefs.autoWatchClipboard ? 'Watching clipboard for links' : '';
        queueState.waitSeconds = 0;
      }
      await persistQueue();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-skip' && msg.itemId) {
    (async () => {
      await ensureQueueLoaded();
      claims.delete(msg.itemId);
      queueState.items = queueState.items.filter((i) => i.id !== msg.itemId);
      if (queueState.forceSendId === msg.itemId) queueState.forceSendId = '';
      const prefs = await getPrefs();
      if (queueState.items.length === 0) {
        queueState.lastError = null;
        queueState.status = prefs.autoWatchClipboard ? 'watching' : 'idle';
        queueState.statusText = prefs.autoWatchClipboard ? 'Watching clipboard for links' : '';
        queueState.waitSeconds = 0;
      }
      await persistQueue();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-clear') {
    (async () => {
      await ensureQueueLoaded();
      claims.clear();
      queueState.items = [];
      queueState.forceSendId = '';
      queueState.waitSeconds = 0;
      queueState.lastError = null;
      const prefs = await getPrefs();
      queueState.status = queueState.paused
        ? 'paused'
        : prefs.autoWatchClipboard
          ? 'watching'
          : 'idle';
      queueState.statusText = queueState.paused
        ? 'Paused'
        : prefs.autoWatchClipboard
          ? 'Watching clipboard for links'
          : '';
      await persistQueue();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-toggle-pause') {
    (async () => {
      await ensureQueueLoaded();
      queueState.paused = !queueState.paused;
      const prefs = await getPrefs();
      if (queueState.paused) {
        queueState.status = 'paused';
        queueState.statusText = queueState.items.length
          ? `Paused · ${queueState.items.length} queued`
          : 'Paused';
      } else {
        queueState.status = queueState.items.length
          ? 'waiting'
          : prefs.autoWatchClipboard
            ? 'watching'
            : 'idle';
        queueState.statusText = queueState.items.length
          ? `Ready to send ${queueState.items.length} queued`
          : prefs.autoWatchClipboard
            ? 'Watching clipboard for links'
            : '';
      }
      await persistQueue();
      sendResponse({ ok: true, paused: queueState.paused });
    })();
    return true;
  }

  if (msg.type === 'pane:queue-force-send' && msg.itemId) {
    (async () => {
      await ensureQueueLoaded();
      const item = queueState.items.find((i) => i.id === msg.itemId);
      if (item) {
        item.failed = false;
        item.error = '';
      }
      queueState.paused = false;
      queueState.lastError = null;
      queueState.forceSendId = String(msg.itemId);
      claims.delete(msg.itemId);
      queueState.status = 'sending';
      queueState.statusText = 'Sending link now…';
      await persistQueue();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'pane:set-unblock') {
    applyHeaderRule(Boolean(msg.enabled)).then(sendResponse);
    return true;
  }

  if (msg.type === 'pane:set-ua') {
    applyUserAgentRule(msg.mode || 'auto').then(sendResponse);
    return true;
  }

  if (msg.type === 'pane:ensure-rules') {
    syncAllRules().then(sendResponse);
    return true;
  }

  if (msg.type === 'pane:get-rule-status') {
    chrome.declarativeNetRequest
      .getSessionRules()
      .then((rules) => {
        const headerActive = rules.some((r) => r.id === HEADER_RULE_ID);
        const uaActive = rules.some((r) => r.id === UA_RULE_ID);
        sendResponse({ ok: true, active: headerActive, uaActive });
      })
      .catch(() => sendResponse({ ok: false, active: false, uaActive: false }));
    return true;
  }

  if (msg.type === 'pane:open-tab' && msg.url && /^https?:\/\//i.test(msg.url)) {
    chrome.tabs.create({ url: msg.url });
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
