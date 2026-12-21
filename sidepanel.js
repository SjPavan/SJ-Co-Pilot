(() => {
  'use strict';

  const STORAGE_KEYS = {
    bookmarks: 'pane.bookmarks.v1',
    history: 'pane.history.v1',
    prefs: 'pane.prefs.v1',
    notes: 'pane.notes.v1',
    lastUrl: 'pane.lastUrl.v1',
    pendingUrl: 'pane.pendingUrl',
    autoQueue: 'pane.autoQueue.v1',
  };

  const MAX_HISTORY = 150;
  const ZOOM_MIN = 50;
  const ZOOM_MAX = 150;
  const ZOOM_STEP = 5;

  const COLOR_SWATCHES = [
    '#6366f1',
    '#8b5cf6',
    '#ec4899',
    '#f97316',
    '#14b8a6',
    '#0ea5e9',
    '#ef4444',
    '#22c55e',
  ];

  const SEARCH_ENGINES = {
    bing: { label: 'Bing', url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}` },
    google: { label: 'Google', url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
    duckduckgo: { label: 'DuckDuckGo', url: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}` },
    wikipedia: { label: 'Wikipedia', url: (q) => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}` },
  };

  const DEFAULT_BOOKMARKS = [
    { id: 'bm-chatgpt', title: 'ChatGPT', url: 'https://chatgpt.com', color: '#14b8a6', pinned: true },
    { id: 'bm-bing', title: 'Bing', url: 'https://www.bing.com', color: '#0ea5e9', pinned: true },
    { id: 'bm-google', title: 'Google', url: 'https://www.google.com', color: '#6366f1', pinned: true },
    { id: 'bm-gh', title: 'GitHub', url: 'https://github.com', color: '#8b5cf6', pinned: true },
    { id: 'bm-wiki', title: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Main_Page', color: '#6366f1', pinned: true },
    { id: 'bm-yt', title: 'YouTube', url: 'https://m.youtube.com', color: '#ef4444', pinned: true },
    { id: 'bm-hn', title: 'Hacker News', url: 'https://news.ycombinator.com', color: '#f97316', pinned: false },
    { id: 'bm-mdn', title: 'MDN Docs', url: 'https://developer.mozilla.org/en-US/', color: '#0ea5e9', pinned: false },
  ];

  const DEFAULT_PREFS = {
    unblockEnabled: true,
    searchEngine: 'bing',
    theme: 'aurora',
    colorMode: 'dark', // 'dark' | 'light' | 'auto'
    compactMode: false,
    showFavStrip: true,
    zoom: 100, // 50..150
    uaMode: 'auto', // 'auto' | 'mobile' | 'desktop'
    pasteAutoGo: true, // Paste & press Enter in omnibox / search bar
    pasteAutoGoChat: false, // Paste URL & press Enter / Send inside sidebar AI chat & site inputs (URLs only)
    autoWatchClipboard: false, // Auto-detect copied URLs, queue, paste in AI chat & press Enter
    autoWaitAiReady: true, // Wait while AI is generating, loading, or checking other companies
    sendOnceOnly: true, // Skip re-sending a link that was already auto-sent once
    showBlockBtn: true, // Show quick block/unblock icon in the address bar
    pasteBlockAction: 'skip', // 'skip' (skip auto-enter) | 'block' (block pasting completely)
    blockCopyOnBlocked: false, // Also block copy/cut on blocked sites inside sidebar
    pasteBlockSites: [],
    pasteBlockKeywords: [],
    startupMode: 'home', // 'home' | 'last' | 'custom'
    customHomeUrl: '',
  };

  const hasChrome = typeof chrome !== 'undefined' && Boolean(chrome.storage && chrome.storage.local);
  const systemDarkMq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  async function storageGet(key, fallback) {
    if (hasChrome) {
      const data = await chrome.storage.local.get(key);
      return data[key] !== undefined ? data[key] : fallback;
    }
    try {
      const raw = localStorage.getItem(key);
      return raw !== null ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  async function storageSet(key, value) {
    if (hasChrome) {
      await chrome.storage.local.set({ [key]: value });
      return;
    }
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore
    }
  }

  // State
  let prefs = { ...DEFAULT_PREFS };
  let bookmarks = DEFAULT_BOOKMARKS.map((b) => ({ ...b }));
  let historyItems = [];
  let notesText = '';
  const navStack = [];
  let navIndex = -1;
  let currentUrl = '';
  let isLoading = false;
  let loadTimer = null;
  let notesSaveTimer = null;
  let editingBookmarkId = null;
  let selectedSwatch = COLOR_SWATCHES[0];
  let acResults = [];
  let acSelectedIndex = -1;
  let toastTimer = null;
  let autoQueue = {
    items: [],
    paused: false,
    status: 'idle',
    statusText: '',
    waitSeconds: 0,
    lastError: null,
    errorLog: [],
  };
  let alivePort = null;
  let portReconnectTimer = null;
  const confirmTimers = new WeakMap();

  const $ = (id) => document.getElementById(id);
  const el = {
    html: document.documentElement,
    shell: $('shell'),
    backBtn: $('backBtn'),
    forwardBtn: $('forwardBtn'),
    reloadBtn: $('reloadBtn'),
    homeBtn: $('homeBtn'),
    zoomResetPill: $('zoomResetPill'),
    grabTabBtn: $('grabTabBtn'),
    notesBtn: $('notesBtn'),
    historyBtn: $('historyBtn'),
    settingsBtn: $('settingsBtn'),
    omniboxForm: $('omniboxForm'),
    modeBadgeBtn: $('modeBadgeBtn'),
    urlInput: $('urlInput'),
    bookmarkBtn: $('bookmarkBtn'),
    copyUrlBtn: $('copyUrlBtn'),
    openExtBtn: $('openExtBtn'),
    blockSiteBtn: $('blockSiteBtn'),
    showBlockBtnToggle: $('showBlockBtnToggle'),
    clearInputBtn: $('clearInputBtn'),
    progressBar: $('progressBar'),
    autocomplete: $('autocomplete'),
    modePopover: $('modePopover'),
    modePopoverTitle: $('modePopoverTitle'),
    modePopoverDesc: $('modePopoverDesc'),
    unblockTogglePop: $('unblockTogglePop'),
    blockIconPopToggle: $('blockIconPopToggle'),
    ruleStatusDot: $('ruleStatusDot'),
    ruleStatusText: $('ruleStatusText'),
    popZoomOutBtn: $('popZoomOutBtn'),
    popZoomInBtn: $('popZoomInBtn'),
    popZoomVal: $('popZoomVal'),
    popBlockHint: $('popBlockHint'),
    openSettingsFromPopBtn: $('openSettingsFromPopBtn'),
    favStrip: $('favStrip'),
    favScroll: $('favScroll'),
    favAddBtn: $('favAddBtn'),
    autoQueueBar: $('autoQueueBar'),
    watchPillToggleBtn: $('watchPillToggleBtn'),
    queueStatusDot: $('queueStatusDot'),
    queueStatusText: $('queueStatusText'),
    watchQueueCount: $('watchQueueCount'),
    queuePauseBtn: $('queuePauseBtn'),
    queueTray: $('queueTray'),
    trayStatusDot: $('trayStatusDot'),
    trayStatusText: $('trayStatusText'),
    queueSendNowBtn: $('queueSendNowBtn'),
    queueRetryBtn: $('queueRetryBtn'),
    queueClearBtn: $('queueClearBtn'),
    queueChips: $('queueChips'),
    queueErrorBox: $('queueErrorBox'),
    queueErrorCount: $('queueErrorCount'),
    queueErrorList: $('queueErrorList'),
    queueClearErrorsBtn: $('queueClearErrorsBtn'),
    diagStatusDesc: $('diagStatusDesc'),
    diagOpenBtn: $('diagOpenBtn'),
    startPage: $('startPage'),
    startStatusDot: $('startStatusDot'),
    startStatusText: $('startStatusText'),
    startSearchForm: $('startSearchForm'),
    startSearchInput: $('startSearchInput'),
    startGrabTabBtn: $('startGrabTabBtn'),
    startManageBookmarksBtn: $('startManageBookmarksBtn'),
    startAddBookmarkBtn: $('startAddBookmarkBtn'),
    bookmarksGrid: $('bookmarksGrid'),
    recentList: $('recentList'),
    startViewAllHistoryBtn: $('startViewAllHistoryBtn'),
    frameStage: $('frameStage'),
    browserFrame: $('browserFrame'),
    loadingOverlay: $('loadingOverlay'),
    loadingDomain: $('loadingDomain'),
    loadingSub: $('loadingSub'),
    notesDrawer: $('notesDrawer'),
    notesTextarea: $('notesTextarea'),
    notesCount: $('notesCount'),
    notesStatus: $('notesStatus'),
    copyNotesBtn: $('copyNotesBtn'),
    clearNotesBtn: $('clearNotesBtn'),
    closeNotesBtn: $('closeNotesBtn'),
    historyDrawer: $('historyDrawer'),
    historyFilterInput: $('historyFilterInput'),
    historyListContainer: $('historyListContainer'),
    clearHistoryBtn: $('clearHistoryBtn'),
    closeHistoryBtn: $('closeHistoryBtn'),
    settingsDrawer: $('settingsDrawer'),
    closeSettingsBtn: $('closeSettingsBtn'),
    colorModeGroup: $('colorModeGroup'),
    showFavStripToggle: $('showFavStripToggle'),
    compactModeToggle: $('compactModeToggle'),
    zoomSlider: $('zoomSlider'),
    zoomOutBtn: $('zoomOutBtn'),
    zoomInBtn: $('zoomInBtn'),
    settingsZoomVal: $('settingsZoomVal'),
    zoomPresets: $('zoomPresets'),
    uaModeGroup: $('uaModeGroup'),
    pasteAutoGoToggle: $('pasteAutoGoToggle'),
    pasteAutoGoChatToggle: $('pasteAutoGoChatToggle'),
    autoWatchClipboardToggle: $('autoWatchClipboardToggle'),
    autoWaitAiReadyToggle: $('autoWaitAiReadyToggle'),
    sendOnceOnlyToggle: $('sendOnceOnlyToggle'),
    searchEngineGroup: $('searchEngineGroup'),
    blockCountLabel: $('blockCountLabel'),
    blockCurrentSiteBtn: $('blockCurrentSiteBtn'),
    pasteBlockActionGroup: $('pasteBlockActionGroup'),
    pasteBlockActionHint: $('pasteBlockActionHint'),
    blockCopyToggle: $('blockCopyToggle'),
    blockSiteInput: $('blockSiteInput'),
    addBlockSiteBtn: $('addBlockSiteBtn'),
    quickBlockAiRow: $('quickBlockAiRow'),
    blockSitesList: $('blockSitesList'),
    clearBlockSitesBtn: $('clearBlockSitesBtn'),
    blockKeywordInput: $('blockKeywordInput'),
    addBlockKeywordBtn: $('addBlockKeywordBtn'),
    blockKeywordsList: $('blockKeywordsList'),
    clearBlockKeywordsBtn: $('clearBlockKeywordsBtn'),
    unblockToggle: $('unblockToggle'),
    startupModeGroup: $('startupModeGroup'),
    customHomeInput: $('customHomeInput'),
    manageBookmarksCard: $('manageBookmarksCard'),
    bmCountLabel: $('bmCountLabel'),
    settingsAddBmBtn: $('settingsAddBmBtn'),
    bmManagerList: $('bmManagerList'),
    exportBmBtn: $('exportBmBtn'),
    importBmBtn: $('importBmBtn'),
    importBmFile: $('importBmFile'),
    restoreBmBtn: $('restoreBmBtn'),
    removeAllBmBtn: $('removeAllBmBtn'),
    settingsClearHistoryBtn: $('settingsClearHistoryBtn'),
    histCountLabel: $('histCountLabel'),
    settingsClearNotesBtn: $('settingsClearNotesBtn'),
    resetSettingsBtn: $('resetSettingsBtn'),
    bookmarkModal: $('bookmarkModal'),
    bookmarkModalTitle: $('bookmarkModalTitle'),
    bookmarkForm: $('bookmarkForm'),
    closeBookmarkModalBtn: $('closeBookmarkModalBtn'),
    bmTitleInput: $('bmTitleInput'),
    bmUrlInput: $('bmUrlInput'),
    bmColorRow: $('bmColorRow'),
    bmPinnedInput: $('bmPinnedInput'),
    bmDeleteBtn: $('bmDeleteBtn'),
    bmCancelBtn: $('bmCancelBtn'),
    toast: $('toast'),
  };

  // Helpers
  function safeHttpUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
      const u = new URL(raw.trim());
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
    } catch {
      return null;
    }
    return null;
  }

  function getHost(url) {
    try {
      return new URL(url).hostname.replace(/^www\./i, '');
    } catch {
      return url;
    }
  }

  function formatDisplayUrl(url) {
    if (!url) return '';
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./i, '');
      const pathPart = u.pathname === '/' ? '' : u.pathname;
      const q = u.search ? (u.search.length > 22 ? u.search.slice(0, 22) + '…' : u.search) : '';
      return host + pathPart + q;
    } catch {
      return url;
    }
  }

  function normalizeCompareUrl(u) {
    try {
      const p = new URL(u);
      return (p.origin + p.pathname).replace(/\/$/, '') + p.search;
    } catch {
      return (u || '').trim().replace(/\/$/, '');
    }
  }

  function resolveInputToUrl(raw) {
    const text = (raw || '').trim();
    if (!text) return null;
    if (/^https?:\/\//i.test(text)) return safeHttpUrl(text);
    const looksLikeUrl = !/\s/.test(text) && (/^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i.test(text) || /^localhost(:\d+)?(\/.*)?$/i.test(text));
    if (looksLikeUrl) {
      const proto = /^localhost/i.test(text) ? 'http://' : 'https://';
      return safeHttpUrl(proto + text);
    }
    const eng = SEARCH_ENGINES[prefs.searchEngine] || SEARCH_ENGINES.bing;
    return eng.url(text);
  }

  function colorForHost(host) {
    let h = 0;
    for (let i = 0; i < host.length; i++) h = (h * 31 + host.charCodeAt(i)) | 0;
    return COLOR_SWATCHES[Math.abs(h) % COLOR_SWATCHES.length];
  }

  function createSiteBadge(url, title, color, large = false) {
    const badge = document.createElement('span');
    badge.className = large ? 'site-badge lg' : 'site-badge';
    const host = getHost(url);
    badge.style.setProperty('--badge-color', color || colorForHost(host));
    badge.textContent = ((title || host || '?').trim()[0] || '?').toUpperCase();
    return badge;
  }

  function formatRelativeTime(ts) {
    const min = Math.floor((Date.now() - ts) / 60000);
    if (min < 1) return 'Now';
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h`;
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function historyGroupLabel(ts) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ts >= today) return 'Today';
    if (ts >= today - 86400000) return 'Yesterday';
    return new Date(ts).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2200);
  }

  // Two-click inline confirmation (no blocking browser confirm() dialog)
  function requireInlineConfirm(btn, confirmLabel, onConfirm) {
    if (btn.dataset.confirming === '1') {
      clearTimeout(confirmTimers.get(btn));
      btn.dataset.confirming = '';
      btn.classList.remove('confirming');
      if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
      onConfirm();
      return;
    }
    btn.dataset.origHtml = btn.innerHTML;
    btn.dataset.confirming = '1';
    btn.classList.add('confirming');
    btn.textContent = confirmLabel;
    const t = setTimeout(() => {
      btn.dataset.confirming = '';
      btn.classList.remove('confirming');
      if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
    }, 3200);
    confirmTimers.set(btn, t);
  }

  // Theme & Zoom Application
  function effectiveColorMode() {
    if (prefs.colorMode === 'light') return 'light';
    if (prefs.colorMode === 'dark') return 'dark';
    return systemDarkMq && systemDarkMq.matches ? 'dark' : 'light';
  }

  function clampZoom(z) {
    const n = Math.round(Number(z) / 5) * 5;
    if (!Number.isFinite(n)) return 100;
    return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, n));
  }

  function applyZoom() {
    const z = clampZoom(prefs.zoom);
    prefs.zoom = z;
    const scale = z / 100;
    if (z === 100) {
      el.browserFrame.style.transform = '';
      el.browserFrame.style.width = '100%';
      el.browserFrame.style.height = '100%';
    } else {
      el.browserFrame.style.transform = `scale(${scale})`;
      el.browserFrame.style.width = `${100 / scale}%`;
      el.browserFrame.style.height = `${100 / scale}%`;
    }
    el.zoomSlider.value = String(z);
    el.settingsZoomVal.textContent = `${z}%`;
    el.popZoomVal.textContent = `${z}%`;
    el.zoomResetPill.textContent = `${z}%`;
    el.zoomResetPill.classList.toggle('hidden', z === 100);
    el.zoomPresets.querySelectorAll('.preset-chip').forEach((c) => {
      c.classList.toggle('active', Number(c.dataset.zoom) === z);
    });
  }

  async function setZoom(nextZoom, announce = false) {
    prefs.zoom = clampZoom(nextZoom);
    applyZoom();
    await storageSet(STORAGE_KEYS.prefs, prefs);
    if (announce) showToast(`Page size: ${prefs.zoom}%`);
  }

  function applyPrefs() {
    el.html.setAttribute('data-theme', prefs.theme);
    el.html.setAttribute('data-mode', effectiveColorMode());
    el.shell.classList.toggle('is-compact', Boolean(prefs.compactMode));
    el.favStrip.classList.toggle('hidden', !prefs.showFavStrip);

    // Shield & header unblock sync
    el.modeBadgeBtn.classList.toggle('active', Boolean(prefs.unblockEnabled));
    el.unblockToggle.checked = Boolean(prefs.unblockEnabled);
    el.unblockTogglePop.checked = Boolean(prefs.unblockEnabled);
    el.modePopoverTitle.textContent = prefs.unblockEnabled ? 'Frame Unblock Active' : 'Strict Header Mode';
    el.modePopoverDesc.textContent = prefs.unblockEnabled
      ? 'Removes X-Frame-Options & CSP headers on sidebar frames only.'
      : 'Leaves site frame headers unchanged. Some sites may not load.';

    // Controls state
    el.showFavStripToggle.checked = Boolean(prefs.showFavStrip);
    el.compactModeToggle.checked = Boolean(prefs.compactMode);
    el.pasteAutoGoToggle.checked = Boolean(prefs.pasteAutoGo);
    el.pasteAutoGoChatToggle.checked = Boolean(prefs.pasteAutoGoChat);
    el.autoWatchClipboardToggle.checked = Boolean(prefs.autoWatchClipboard);
    el.autoWaitAiReadyToggle.checked =
      typeof prefs.autoWaitAiReady === 'boolean' ? prefs.autoWaitAiReady : true;
    el.sendOnceOnlyToggle.checked =
      typeof prefs.sendOnceOnly === 'boolean' ? prefs.sendOnceOnly : true;
    el.showBlockBtnToggle.checked =
      typeof prefs.showBlockBtn === 'boolean' ? prefs.showBlockBtn : true;
    if (el.blockIconPopToggle) {
      el.blockIconPopToggle.checked =
        typeof prefs.showBlockBtn === 'boolean' ? prefs.showBlockBtn : true;
    }
    el.blockCopyToggle.checked = Boolean(prefs.blockCopyOnBlocked);
    renderAutoQueue();

    if (!Array.isArray(prefs.pasteBlockSites)) prefs.pasteBlockSites = [];
    if (!Array.isArray(prefs.pasteBlockKeywords)) prefs.pasteBlockKeywords = [];

    el.pasteBlockActionGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.blockAction === prefs.pasteBlockAction);
    });
    el.pasteBlockActionHint.textContent =
      prefs.pasteBlockAction === 'block'
        ? 'Completely blocks pasting on blocked sites or when text matches blocked words.'
        : "Paste still works, but won't auto-submit links in AI chat or auto-go in search bar.";

    renderBlockLists();
    updateBlockHints();

    el.colorModeGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === prefs.colorMode);
    });
    el.uaModeGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.ua === prefs.uaMode);
    });
    el.searchEngineGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.engine === prefs.searchEngine);
    });
    el.startupModeGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.startup === prefs.startupMode);
    });
    el.customHomeInput.classList.toggle('hidden', prefs.startupMode !== 'custom');
    if (document.activeElement !== el.customHomeInput) {
      el.customHomeInput.value = prefs.customHomeUrl || '';
    }
    document.querySelectorAll('.theme-dot').forEach((d) => {
      d.classList.toggle('active', d.dataset.themePick === prefs.theme);
    });

    applyZoom();
    updateCounts();
  }

  // -------------------------------------------------------------------------
  // Paste & Copy Block List Helpers
  // -------------------------------------------------------------------------
  function normalizeDomainPattern(raw) {
    return String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split('/')[0]
      .split('?')[0]
      .split('#')[0]
      .split(':')[0]
      .trim();
  }

  function hostMatchesBlockedSite(hostOrUrl) {
    if (!hostOrUrl || !Array.isArray(prefs.pasteBlockSites) || !prefs.pasteBlockSites.length) return null;
    const h = normalizeDomainPattern(hostOrUrl);
    if (!h) return null;
    for (const pattern of prefs.pasteBlockSites) {
      const p = normalizeDomainPattern(pattern);
      if (!p) continue;
      if (h === p || h.endsWith('.' + p)) return p;
    }
    return null;
  }

  function textMatchesBlockedKeyword(text) {
    if (!text || !Array.isArray(prefs.pasteBlockKeywords) || !prefs.pasteBlockKeywords.length) return null;
    const low = String(text).toLowerCase();
    for (const kw of prefs.pasteBlockKeywords) {
      const clean = String(kw || '').trim().toLowerCase();
      if (clean && low.includes(clean)) return kw;
    }
    return null;
  }

  function evaluateSearchBarPasteBlock(pastedText) {
    const kw = textMatchesBlockedKeyword(pastedText);
    if (kw) return `“${kw}”`;
    // Check if the pasted string itself is a blocked domain / URL
    if (pastedText && !/\s/.test(pastedText.trim()) && pastedText.includes('.')) {
      const matchedPasted = hostMatchesBlockedSite(pastedText);
      if (matchedPasted) return matchedPasted;
    }
    // Also check currently open site inside sidebar
    if (currentUrl) {
      const matchedCur = hostMatchesBlockedSite(currentUrl);
      if (matchedCur) return matchedCur;
    }
    return null;
  }

  function updateBlockHints() {
    const curHost = currentUrl ? normalizeDomainPattern(currentUrl) : '';
    const matched = curHost ? hostMatchesBlockedSite(currentUrl) : null;
    // Quick block icon in the address bar
    if (el.blockSiteBtn) {
      const showIcon = Boolean(prefs.showBlockBtn && currentUrl);
      el.blockSiteBtn.classList.toggle('hidden', !showIcon);
      el.blockSiteBtn.classList.toggle('blocked', Boolean(matched));
      el.blockSiteBtn.setAttribute('aria-pressed', matched ? 'true' : 'false');
      el.blockSiteBtn.title = matched
        ? `Unblock ${matched} (click to remove from block list)`
        : curHost
          ? `Block ${curHost} (add to block list)`
          : 'Block this site';
    }
    if (curHost && matched) {
      el.blockCurrentSiteBtn.textContent = '✓ Blocked — unblock';
      el.blockCurrentSiteBtn.disabled = false;
      el.blockCurrentSiteBtn.style.opacity = '1';
      el.blockCurrentSiteBtn.title = `Click to remove ${matched} from block list`;
      el.popBlockHint.textContent = prefs.pasteBlockAction === 'block'
        ? `Paste blocked on ${matched}`
        : `Auto-enter off on ${matched}`;
    } else {
      el.blockCurrentSiteBtn.textContent = '+ Block current';
      el.blockCurrentSiteBtn.disabled = !curHost;
      el.blockCurrentSiteBtn.style.opacity = curHost ? '1' : '0.45';
      el.blockCurrentSiteBtn.title = curHost ? `Add ${curHost} to block list` : 'Open a site first';
      el.popBlockHint.textContent = 'Need more controls?';
    }
  }

  function renderBlockLists() {
    const sites = Array.isArray(prefs.pasteBlockSites) ? prefs.pasteBlockSites : [];
    const kws = Array.isArray(prefs.pasteBlockKeywords) ? prefs.pasteBlockKeywords : [];
    el.blockCountLabel.textContent = String(sites.length + kws.length);

    el.blockSitesList.innerHTML = '';
    if (sites.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'tag-empty';
      empty.textContent = 'No blocked sites yet.';
      el.blockSitesList.appendChild(empty);
    } else {
      sites.forEach((site) => {
        const tag = document.createElement('span');
        tag.className = 'block-tag';
        const txt = document.createElement('span');
        txt.textContent = site;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'block-tag-del';
        del.setAttribute('aria-label', `Remove ${site}`);
        del.textContent = '×';
        del.addEventListener('click', () => removeBlockedSite(site));
        tag.append(txt, del);
        el.blockSitesList.appendChild(tag);
      });
    }

    el.quickBlockAiRow.querySelectorAll('.mini-pill').forEach((btn) => {
      const preset = normalizeDomainPattern(btn.dataset.blockPreset);
      btn.classList.toggle('added', sites.includes(preset));
    });

    el.blockKeywordsList.innerHTML = '';
    if (kws.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'tag-empty';
      empty.textContent = 'No blocked words yet.';
      el.blockKeywordsList.appendChild(empty);
    } else {
      kws.forEach((kw) => {
        const tag = document.createElement('span');
        tag.className = 'block-tag keyword';
        const txt = document.createElement('span');
        txt.textContent = kw;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'block-tag-del';
        del.setAttribute('aria-label', `Remove ${kw}`);
        del.textContent = '×';
        del.addEventListener('click', async () => {
          prefs.pasteBlockKeywords = prefs.pasteBlockKeywords.filter((k) => k !== kw);
          await storageSet(STORAGE_KEYS.prefs, prefs);
          renderBlockLists();
          showToast(`Removed “${kw}”`);
        });
        tag.append(txt, del);
        el.blockKeywordsList.appendChild(tag);
      });
    }
  }

  async function addBlockedSite(raw) {
    const clean = normalizeDomainPattern(raw);
    if (!clean || !clean.includes('.')) {
      showToast('Enter a valid domain (e.g. chatgpt.com)');
      return false;
    }
    if (!prefs.pasteBlockSites.includes(clean)) {
      prefs.pasteBlockSites.push(clean);
      await storageSet(STORAGE_KEYS.prefs, prefs);
      renderBlockLists();
      updateBlockHints();
      showToast(`Added ${clean} to block list`);
    } else {
      showToast(`${clean} is already blocked`);
    }
    return true;
  }

  async function removeBlockedSite(pattern) {
    const before = Array.isArray(prefs.pasteBlockSites) ? prefs.pasteBlockSites.length : 0;
    if (!before) return false;
    const target = normalizeDomainPattern(pattern);
    prefs.pasteBlockSites = prefs.pasteBlockSites.filter(
      (s) => normalizeDomainPattern(s) !== target
    );
    if (prefs.pasteBlockSites.length === before) return false;
    await storageSet(STORAGE_KEYS.prefs, prefs);
    renderBlockLists();
    updateBlockHints();
    showToast(`Removed ${target} from block list`);
    return true;
  }

  async function toggleBlockCurrentSite() {
    if (!currentUrl) {
      showToast('Open a site first, then block it');
      return;
    }
    const matched = hostMatchesBlockedSite(currentUrl);
    if (matched) await removeBlockedSite(matched);
    else await addBlockedSite(currentUrl);
  }

  async function addBlockedKeywords(raw) {
    const parts = String(raw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return false;
    let added = 0;
    for (const part of parts) {
      const low = part.toLowerCase();
      if (!prefs.pasteBlockKeywords.some((k) => k.toLowerCase() === low)) {
        prefs.pasteBlockKeywords.push(part.slice(0, 48));
        added += 1;
      }
    }
    if (added > 0) {
      await storageSet(STORAGE_KEYS.prefs, prefs);
      renderBlockLists();
      showToast(added === 1 ? `Blocked “${parts[0]}”` : `Added ${added} blocked words`);
    } else {
      showToast('Already on block list');
    }
    return true;
  }

  function updateCounts() {
    el.bmCountLabel.textContent = String(bookmarks.length);
    el.histCountLabel.textContent = String(historyItems.length);
  }

  // Background rule sync
  async function syncRuleStatus() {
    if (!hasChrome || !chrome.runtime) {
      el.ruleStatusDot.classList.toggle('off', !prefs.unblockEnabled);
      el.ruleStatusText.textContent = prefs.unblockEnabled ? 'Preview mode' : 'Disabled';
      el.startStatusDot.classList.toggle('off', !prefs.unblockEnabled);
      el.startStatusText.textContent = prefs.unblockEnabled ? 'Sidebar unblock active' : 'Strict header mode';
      return;
    }
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'pane:get-rule-status' });
      const active = Boolean(resp && resp.active);
      el.ruleStatusDot.classList.toggle('off', !active);
      el.ruleStatusText.textContent = active ? 'Rule active (sidebar only)' : 'Rule paused';
      el.startStatusDot.classList.toggle('off', !active);
      el.startStatusText.textContent = active ? 'Sidebar unblock active' : 'Strict header mode';
    } catch {
      el.ruleStatusDot.classList.add('off');
      el.ruleStatusText.textContent = 'Worker waking…';
    }
  }

  async function setUnblockEnabled(enabled) {
    prefs.unblockEnabled = Boolean(enabled);
    await storageSet(STORAGE_KEYS.prefs, prefs);
    applyPrefs();
    if (hasChrome && chrome.runtime) {
      await chrome.runtime.sendMessage({ type: 'pane:set-unblock', enabled: prefs.unblockEnabled }).catch(() => {});
    }
    await syncRuleStatus();
    showToast(prefs.unblockEnabled ? 'Frame unblock enabled' : 'Strict headers enabled');
    if (currentUrl) reloadOrStop();
  }

  async function setUaMode(mode) {
    prefs.uaMode = mode;
    await storageSet(STORAGE_KEYS.prefs, prefs);
    applyPrefs();
    if (hasChrome && chrome.runtime) {
      await chrome.runtime.sendMessage({ type: 'pane:set-ua', mode }).catch(() => {});
    }
    showToast(mode === 'mobile' ? 'Mobile view enabled' : mode === 'desktop' ? 'Desktop view enabled' : 'Auto layout restored');
    if (currentUrl) reloadOrStop();
  }

  // Navigation
  function updateNavControls() {
    el.backBtn.disabled = navIndex <= 0;
    el.forwardBtn.disabled = navIndex >= navStack.length - 1;
    el.reloadBtn.classList.toggle('is-loading', isLoading);
    el.progressBar.classList.toggle('active', isLoading);

    const saved = Boolean(currentUrl && bookmarks.some((b) => normalizeCompareUrl(b.url) === normalizeCompareUrl(currentUrl)));
    el.bookmarkBtn.classList.toggle('bookmarked', saved);
    el.bookmarkBtn.classList.toggle('hidden', !currentUrl);
    el.copyUrlBtn.classList.toggle('hidden', !currentUrl);
    el.openExtBtn.classList.toggle('hidden', !currentUrl);

    if (document.activeElement !== el.urlInput) {
      el.urlInput.value = currentUrl ? formatDisplayUrl(currentUrl) : '';
      updateClearButton();
    }

    el.favScroll.querySelectorAll('.fav-chip').forEach((chip) => {
      chip.classList.toggle('active', Boolean(currentUrl && normalizeCompareUrl(chip.dataset.url) === normalizeCompareUrl(currentUrl)));
    });
    updateBlockHints();
  }

  function setLoading(active, url) {
    isLoading = Boolean(active);
    clearTimeout(loadTimer);
    if (active) {
      el.loadingDomain.textContent = url ? getHost(url) : 'Loading…';
      el.loadingSub.textContent = prefs.uaMode === 'mobile' ? 'Opening mobile view…' : 'Opening in sidebar…';
      el.loadingOverlay.classList.remove('hidden');
      loadTimer = setTimeout(() => {
        if (isLoading) {
          isLoading = false;
          el.loadingOverlay.classList.add('hidden');
          updateNavControls();
        }
      }, 8000);
    } else {
      el.loadingOverlay.classList.add('hidden');
    }
    updateNavControls();
  }

  function showStartPage(push = true) {
    closeOverlays();
    currentUrl = '';
    setLoading(false);
    el.frameStage.classList.add('hidden');
    el.browserFrame.src = 'about:blank';
    el.startPage.classList.remove('hidden');
    if (push && navStack[navIndex]?.url !== '') {
      navStack.splice(navIndex + 1);
      navStack.push({ url: '' });
      navIndex = navStack.length - 1;
    }
    updateNavControls();
    renderRecentHistory();
  }

  function navigateTo(rawInput, { push = true } = {}) {
    const targetUrl = resolveInputToUrl(rawInput);
    if (!targetUrl) return;
    closeOverlays();
    currentUrl = targetUrl;

    if (push) {
      if (!navStack[navIndex] || navStack[navIndex].url !== targetUrl) {
        navStack.splice(navIndex + 1);
        navStack.push({ url: targetUrl });
        navIndex = navStack.length - 1;
      }
    }

    el.startPage.classList.add('hidden');
    el.frameStage.classList.remove('hidden');
    setLoading(true, targetUrl);
    el.browserFrame.src = targetUrl;
    storageSet(STORAGE_KEYS.lastUrl, targetUrl);
    recordHistory(targetUrl);
    updateNavControls();
    el.urlInput.blur();
  }

  function goBack() {
    if (navIndex <= 0) return;
    navIndex -= 1;
    const entry = navStack[navIndex];
    if (!entry || !entry.url) showStartPage(false);
    else navigateTo(entry.url, { push: false });
  }

  function goForward() {
    if (navIndex >= navStack.length - 1) return;
    navIndex += 1;
    const entry = navStack[navIndex];
    if (!entry || !entry.url) showStartPage(false);
    else navigateTo(entry.url, { push: false });
  }

  function reloadOrStop() {
    if (isLoading) {
      setLoading(false);
      return;
    }
    if (!currentUrl) {
      syncRuleStatus();
      showToast('Refreshed');
      return;
    }
    setLoading(true, currentUrl);
    el.browserFrame.src = currentUrl;
  }

  async function grabActiveTab() {
    if (!hasChrome || !chrome.tabs) {
      showToast('Active tab access requires Edge extension');
      return;
    }
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const active = tabs && tabs[0];
      if (!active || !active.url || !/^https?:\/\//i.test(active.url)) {
        showToast('Current tab is not a web page');
        return;
      }
      navigateTo(active.url);
    } catch {
      showToast('Could not read active tab');
    }
  }

  // History
  async function recordHistory(url) {
    if (!safeHttpUrl(url)) return;
    const norm = normalizeCompareUrl(url);
    historyItems = historyItems.filter((h) => !(normalizeCompareUrl(h.url) === norm && Date.now() - h.ts < 60000));
    historyItems.unshift({
      id: 'h-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      url,
      title: getHost(url),
      ts: Date.now(),
    });
    if (historyItems.length > MAX_HISTORY) historyItems.length = MAX_HISTORY;
    await storageSet(STORAGE_KEYS.history, historyItems);
    updateCounts();
    if (!el.startPage.classList.contains('hidden')) renderRecentHistory();
    if (!el.historyDrawer.classList.contains('hidden')) renderHistoryDrawer();
  }

  function renderRecentHistory() {
    el.recentList.innerHTML = '';
    const slice = historyItems.slice(0, 5);
    if (slice.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Visited websites will appear here.';
      el.recentList.appendChild(empty);
      return;
    }
    for (const item of slice) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'recent-row';
      row.appendChild(createSiteBadge(item.url, item.title));
      const meta = document.createElement('div');
      meta.className = 'recent-meta';
      const t = document.createElement('div');
      t.className = 'recent-title';
      t.textContent = item.title || getHost(item.url);
      const s = document.createElement('div');
      s.className = 'recent-sub';
      s.textContent = formatDisplayUrl(item.url);
      meta.append(t, s);
      const tm = document.createElement('span');
      tm.className = 'recent-time';
      tm.textContent = formatRelativeTime(item.ts);
      row.append(meta, tm);
      row.addEventListener('click', () => navigateTo(item.url));
      el.recentList.appendChild(row);
    }
  }

  function renderHistoryDrawer() {
    const q = el.historyFilterInput.value.trim().toLowerCase();
    el.historyListContainer.innerHTML = '';
    const filtered = historyItems.filter(
      (h) => !q || (h.title || '').toLowerCase().includes(q) || h.url.toLowerCase().includes(q)
    );
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.style.marginTop = '12px';
      empty.textContent = q ? 'No matching entries.' : 'History is empty.';
      el.historyListContainer.appendChild(empty);
      return;
    }
    let lastGroup = '';
    for (const item of filtered) {
      const grp = historyGroupLabel(item.ts);
      if (grp !== lastGroup) {
        lastGroup = grp;
        const lbl = document.createElement('div');
        lbl.className = 'history-group-label';
        lbl.textContent = grp;
        el.historyListContainer.appendChild(lbl);
      }
      const row = document.createElement('div');
      row.className = 'history-item';
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.appendChild(createSiteBadge(item.url, item.title));
      const meta = document.createElement('div');
      meta.className = 'history-item-meta';
      const title = document.createElement('div');
      title.className = 'history-item-title';
      title.textContent = item.title || getHost(item.url);
      const u = document.createElement('div');
      u.className = 'history-item-url';
      u.textContent = formatDisplayUrl(item.url);
      meta.append(title, u);
      const tm = document.createElement('span');
      tm.className = 'history-item-time';
      tm.textContent = formatRelativeTime(item.ts);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'history-del';
      del.setAttribute('aria-label', 'Delete entry');
      del.textContent = '×';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        historyItems = historyItems.filter((x) => x.id !== item.id);
        await storageSet(STORAGE_KEYS.history, historyItems);
        updateCounts();
        renderHistoryDrawer();
        renderRecentHistory();
      });
      row.append(meta, tm, del);
      row.addEventListener('click', () => navigateTo(item.url));
      el.historyListContainer.appendChild(row);
    }
  }

  // Bookmarks Rendering + Manager
  async function deleteBookmark(id, label) {
    bookmarks = bookmarks.filter((b) => b.id !== id);
    await storageSet(STORAGE_KEYS.bookmarks, bookmarks);
    renderBookmarks();
    showToast(`Removed ${label || 'bookmark'}`);
  }

  function renderBookmarksManager() {
    el.bmManagerList.innerHTML = '';
    updateCounts();
    if (bookmarks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No saved bookmarks. Add one above or restore defaults.';
      el.bmManagerList.appendChild(empty);
      return;
    }
    for (const bm of bookmarks) {
      const row = document.createElement('div');
      row.className = 'bm-row';
      row.appendChild(createSiteBadge(bm.url, bm.title, bm.color));

      const meta = document.createElement('div');
      meta.className = 'bm-row-meta';
      const title = document.createElement('div');
      title.className = 'bm-row-title';
      title.textContent = bm.title;
      const url = document.createElement('div');
      url.className = 'bm-row-url';
      url.textContent = getHost(bm.url);
      meta.append(title, url);
      row.appendChild(meta);

      const btns = document.createElement('div');
      btns.className = 'bm-row-btns';

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'bm-act' + (bm.pinned !== false ? ' pinned' : '');
      pinBtn.title = bm.pinned !== false ? 'Unpin from favorites bar' : 'Pin to favorites bar';
      pinBtn.setAttribute('aria-label', pinBtn.title);
      pinBtn.textContent = bm.pinned !== false ? '★' : '☆';
      pinBtn.addEventListener('click', async () => {
        bm.pinned = bm.pinned === false;
        await storageSet(STORAGE_KEYS.bookmarks, bookmarks);
        renderBookmarks();
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'bm-act';
      editBtn.title = 'Edit bookmark';
      editBtn.setAttribute('aria-label', `Edit ${bm.title}`);
      editBtn.textContent = '✎';
      editBtn.addEventListener('click', () => openBookmarkModal(bm));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'bm-act del';
      delBtn.title = 'Remove bookmark';
      delBtn.setAttribute('aria-label', `Remove ${bm.title}`);
      delBtn.textContent = '×';
      delBtn.addEventListener('click', () => deleteBookmark(bm.id, bm.title));

      btns.append(pinBtn, editBtn, delBtn);
      row.appendChild(btns);
      el.bmManagerList.appendChild(row);
    }
  }

  function renderBookmarks() {
    el.favScroll.innerHTML = '';
    const pinned = bookmarks.filter((b) => b.pinned !== false);
    for (const bm of pinned) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'fav-chip';
      chip.dataset.url = bm.url;
      chip.title = `${bm.title} (right-click to edit)`;
      if (currentUrl && normalizeCompareUrl(bm.url) === normalizeCompareUrl(currentUrl)) {
        chip.classList.add('active');
      }
      chip.appendChild(createSiteBadge(bm.url, bm.title, bm.color));
      const span = document.createElement('span');
      span.textContent = bm.title;
      chip.appendChild(span);
      chip.addEventListener('click', () => navigateTo(bm.url));
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openBookmarkModal(bm);
      });
      el.favScroll.appendChild(chip);
    }

    el.bookmarksGrid.innerHTML = '';
    if (bookmarks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.style.gridColumn = '1 / -1';
      empty.textContent = 'No bookmarks saved. Click "+ Add" to pin a site.';
      el.bookmarksGrid.appendChild(empty);
    } else {
      for (const bm of bookmarks) {
        const card = document.createElement('div');
        card.className = 'bm-card';
        card.setAttribute('role', 'button');
        card.tabIndex = 0;
        card.appendChild(createSiteBadge(bm.url, bm.title, bm.color, true));
        const meta = document.createElement('div');
        meta.className = 'bm-card-meta';
        const title = document.createElement('div');
        title.className = 'bm-card-title';
        title.textContent = bm.title;
        const host = document.createElement('div');
        host.className = 'bm-card-host';
        host.textContent = getHost(bm.url);
        meta.append(title, host);
        card.appendChild(meta);

        const acts = document.createElement('div');
        acts.className = 'bm-card-actions';

        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'bm-mini-act';
        edit.title = 'Edit bookmark';
        edit.setAttribute('aria-label', `Edit ${bm.title}`);
        edit.textContent = '✎';
        edit.addEventListener('click', (e) => {
          e.stopPropagation();
          openBookmarkModal(bm);
        });

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'bm-mini-act del';
        del.title = 'Remove bookmark';
        del.setAttribute('aria-label', `Remove ${bm.title}`);
        del.textContent = '×';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          deleteBookmark(bm.id, bm.title);
        });

        acts.append(edit, del);
        card.appendChild(acts);
        card.addEventListener('click', () => navigateTo(bm.url));
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            navigateTo(bm.url);
          }
        });
        el.bookmarksGrid.appendChild(card);
      }
    }

    renderBookmarksManager();
    updateNavControls();
  }

  function renderSwatches() {
    el.bmColorRow.innerHTML = '';
    for (const color of COLOR_SWATCHES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch' + (color === selectedSwatch ? ' selected' : '');
      btn.style.background = color;
      btn.addEventListener('click', () => {
        selectedSwatch = color;
        renderSwatches();
      });
      el.bmColorRow.appendChild(btn);
    }
  }

  function openBookmarkModal(existing = null, prefillUrl = '', prefillTitle = '') {
    closePopover();
    closeAutocomplete();
    editingBookmarkId = existing ? existing.id : null;
    el.bookmarkModalTitle.textContent = existing ? 'Edit Bookmark' : 'Add Bookmark';
    el.bmTitleInput.value = existing ? existing.title : prefillTitle || '';
    el.bmUrlInput.value = existing ? existing.url : prefillUrl || '';
    el.bmPinnedInput.checked = existing ? existing.pinned !== false : true;
    selectedSwatch = existing ? existing.color || COLOR_SWATCHES[0] : colorForHost(getHost(prefillUrl || 'pane'));
    el.bmDeleteBtn.classList.toggle('hidden', !existing);
    renderSwatches();
    el.bookmarkModal.classList.remove('hidden');
    setTimeout(() => (existing || prefillUrl ? el.bmTitleInput : el.bmUrlInput).focus(), 40);
  }

  function closeBookmarkModal() {
    el.bookmarkModal.classList.add('hidden');
    editingBookmarkId = null;
  }

  // Drawers
  function openDrawer(which) {
    closePopover();
    closeAutocomplete();
    closeBookmarkModal();

    const map = {
      history: [el.historyDrawer, el.historyBtn],
      notes: [el.notesDrawer, el.notesBtn],
      settings: [el.settingsDrawer, el.settingsBtn],
    };

    Object.entries(map).forEach(([key, [drawer, btn]]) => {
      const isTarget = key === which && drawer.classList.contains('hidden');
      drawer.classList.toggle('hidden', !isTarget);
      btn.classList.toggle('active', isTarget);
    });

    if (which === 'history' && !el.historyDrawer.classList.contains('hidden')) {
      renderHistoryDrawer();
      setTimeout(() => el.historyFilterInput.focus(), 50);
    } else if (which === 'notes' && !el.notesDrawer.classList.contains('hidden')) {
      updateNotesCount();
      setTimeout(() => el.notesTextarea.focus(), 50);
    } else if (which === 'settings' && !el.settingsDrawer.classList.contains('hidden')) {
      renderBookmarksManager();
      updateCounts();
    }
  }

  function closePopover() {
    el.modePopover.classList.add('hidden');
    el.modeBadgeBtn.setAttribute('aria-expanded', 'false');
  }

  function closeQueueTray() {
    if (!el.queueTray) return;
    el.queueTray.classList.add('hidden');
    if (el.watchPillToggleBtn) el.watchPillToggleBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleQueueTray(forceOpen) {
    if (!el.queueTray) return;
    const willOpen = typeof forceOpen === 'boolean' ? forceOpen : el.queueTray.classList.contains('hidden');
    if (willOpen) {
      closePopover();
      closeAutocomplete();
      el.queueTray.classList.remove('hidden');
      if (el.watchPillToggleBtn) el.watchPillToggleBtn.setAttribute('aria-expanded', 'true');
      renderAutoQueue();
    } else {
      closeQueueTray();
    }
  }

  async function safeCopyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function closeAutocomplete() {
    el.autocomplete.classList.add('hidden');
    acResults = [];
    acSelectedIndex = -1;
  }

  function closeOverlays() {
    closePopover();
    closeQueueTray();
    closeAutocomplete();
    el.historyDrawer.classList.add('hidden');
    el.historyBtn.classList.remove('active');
    el.notesDrawer.classList.add('hidden');
    el.notesBtn.classList.remove('active');
    el.settingsDrawer.classList.add('hidden');
    el.settingsBtn.classList.remove('active');
    closeBookmarkModal();
  }

  // Notes
  function updateNotesCount() {
    const len = el.notesTextarea.value.length;
    el.notesCount.textContent = `${len} ${len === 1 ? 'char' : 'chars'}`;
  }

  // Autocomplete
  function updateClearButton() {
    const focused = document.activeElement === el.urlInput;
    el.clearInputBtn.classList.toggle('hidden', !(focused && el.urlInput.value.length > 0));
  }

  function buildAutocomplete(query) {
    const q = (query || '').trim();
    const low = q.toLowerCase();
    const list = [];
    if (q && !/\s/.test(q) && (/^([a-z0-9-]+\.)+[a-z]{2,}/i.test(q) || /^https?:\/\//i.test(q))) {
      const dest = resolveInputToUrl(q);
      if (dest) list.push({ type: 'url', title: formatDisplayUrl(dest), sub: 'Open website', url: dest, kind: 'Go' });
    }
    for (const b of bookmarks.filter((x) => !low || x.title.toLowerCase().includes(low) || x.url.toLowerCase().includes(low)).slice(0, 4)) {
      list.push({ type: 'bookmark', title: b.title, sub: formatDisplayUrl(b.url), url: b.url, color: b.color, kind: 'Saved' });
    }
    const seen = new Set(list.map((i) => normalizeCompareUrl(i.url)));
    for (const h of historyItems.filter((x) => !seen.has(normalizeCompareUrl(x.url)) && (!low || x.url.toLowerCase().includes(low))).slice(0, 3)) {
      list.push({ type: 'history', title: h.title || getHost(h.url), sub: formatDisplayUrl(h.url), url: h.url, kind: 'History' });
    }
    if (q) {
      const eng = SEARCH_ENGINES[prefs.searchEngine] || SEARCH_ENGINES.bing;
      list.push({ type: 'search', title: `Search “${q}”`, sub: `via ${eng.label}`, url: eng.url(q), kind: 'Search' });
    }
    acResults = list;
    acSelectedIndex = -1;
    renderAutocomplete();
  }

  function renderAutocomplete() {
    if (acResults.length === 0) {
      el.autocomplete.classList.add('hidden');
      return;
    }
    el.autocomplete.innerHTML = '';
    acResults.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ac-item' + (idx === acSelectedIndex ? ' selected' : '');
      if (item.type === 'search' || item.type === 'url') {
        const ic = document.createElement('span');
        ic.className = 'ac-icon';
        ic.textContent = item.type === 'search' ? '⌕' : '↗';
        btn.appendChild(ic);
      } else {
        btn.appendChild(createSiteBadge(item.url, item.title, item.color));
      }
      const txt = document.createElement('div');
      txt.className = 'ac-text';
      const t = document.createElement('div');
      t.className = 'ac-title';
      t.textContent = item.title;
      const s = document.createElement('div');
      s.className = 'ac-sub';
      s.textContent = item.sub;
      txt.append(t, s);
      const kind = document.createElement('span');
      kind.className = 'ac-kind';
      kind.textContent = item.kind;
      btn.append(txt, kind);
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        closeAutocomplete();
        navigateTo(item.url);
      });
      el.autocomplete.appendChild(btn);
    });
    el.autocomplete.classList.remove('hidden');
  }

  function focusOmnibox() {
    closePopover();
    el.urlInput.focus();
    el.urlInput.value = currentUrl || '';
    el.urlInput.select();
    updateClearButton();
    buildAutocomplete(el.urlInput.value);
  }

  function exportBookmarksJson() {
    const blob = new Blob([JSON.stringify(bookmarks, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sj-co-pilot-bookmarks.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Exported sj-co-pilot-bookmarks.json');
  }

  function wireEvents() {
    // Header Chrome
    el.backBtn.addEventListener('click', goBack);
    el.forwardBtn.addEventListener('click', goForward);
    el.reloadBtn.addEventListener('click', reloadOrStop);
    el.homeBtn.addEventListener('click', () => showStartPage(true));
    el.zoomResetPill.addEventListener('click', () => setZoom(100, true));
    el.grabTabBtn.addEventListener('click', grabActiveTab);
    el.startGrabTabBtn.addEventListener('click', grabActiveTab);
    el.notesBtn.addEventListener('click', () => openDrawer('notes'));
    el.historyBtn.addEventListener('click', () => openDrawer('history'));
    el.settingsBtn.addEventListener('click', () => openDrawer('settings'));
    el.closeNotesBtn.addEventListener('click', closeOverlays);
    el.closeHistoryBtn.addEventListener('click', closeOverlays);
    el.closeSettingsBtn.addEventListener('click', closeOverlays);

    // Omnibox
    el.omniboxForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (acSelectedIndex >= 0 && acResults[acSelectedIndex]) {
        const picked = acResults[acSelectedIndex];
        closeAutocomplete();
        navigateTo(picked.url);
        return;
      }
      const val = el.urlInput.value.trim();
      closeAutocomplete();
      if (val) navigateTo(val);
    });

    // Paste & Go + Block List check in Omnibox
    el.urlInput.addEventListener('paste', (e) => {
      const pastedText = (e.clipboardData && e.clipboardData.getData('text/plain')) || el.urlInput.value;
      const reason = evaluateSearchBarPasteBlock(pastedText);
      if (reason) {
        if (prefs.pasteBlockAction === 'block') {
          e.preventDefault();
          showToast(`Paste blocked (${reason})`);
          return;
        }
        if (prefs.pasteAutoGo) showToast(`Auto-Go skipped (${reason})`);
        return;
      }
      if (!prefs.pasteAutoGo) return;
      setTimeout(() => {
        const val = el.urlInput.value.trim();
        if (val) {
          closeAutocomplete();
          navigateTo(val);
        }
      }, 30);
    });

    el.urlInput.addEventListener('focus', () => {
      closePopover();
      el.urlInput.value = currentUrl || '';
      setTimeout(() => el.urlInput.select(), 0);
      updateClearButton();
      buildAutocomplete(el.urlInput.value);
    });

    el.urlInput.addEventListener('input', () => {
      updateClearButton();
      buildAutocomplete(el.urlInput.value);
    });

    el.urlInput.addEventListener('blur', () => {
      setTimeout(() => {
        closeAutocomplete();
        el.urlInput.value = currentUrl ? formatDisplayUrl(currentUrl) : '';
        updateClearButton();
      }, 140);
    });

    el.urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeAutocomplete();
        el.urlInput.blur();
      } else if (e.key === 'ArrowDown' && acResults.length) {
        e.preventDefault();
        acSelectedIndex = (acSelectedIndex + 1) % acResults.length;
        renderAutocomplete();
      } else if (e.key === 'ArrowUp' && acResults.length) {
        e.preventDefault();
        acSelectedIndex = acSelectedIndex <= 0 ? acResults.length - 1 : acSelectedIndex - 1;
        renderAutocomplete();
      }
    });

    el.clearInputBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      el.urlInput.value = '';
      updateClearButton();
      buildAutocomplete('');
      el.urlInput.focus();
    });

    el.bookmarkBtn.addEventListener('click', () => {
      if (!currentUrl) return openBookmarkModal(null);
      const existing = bookmarks.find((b) => normalizeCompareUrl(b.url) === normalizeCompareUrl(currentUrl));
      if (existing) openBookmarkModal(existing);
      else openBookmarkModal(null, currentUrl, getHost(currentUrl));
    });

    el.copyUrlBtn.addEventListener('click', async () => {
      if (!currentUrl) return;
      const ok = await safeCopyText(currentUrl);
      showToast(ok ? 'URL copied' : 'Copy failed');
    });

    el.openExtBtn.addEventListener('click', () => {
      if (!currentUrl) return;
      if (hasChrome && chrome.tabs) chrome.tabs.create({ url: currentUrl });
      else window.open(currentUrl, '_blank', 'noopener,noreferrer');
    });

    // Shield Popover
    el.modeBadgeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.modePopover.classList.contains('hidden');
      closeAutocomplete();
      closeQueueTray();
      if (willOpen) {
        el.modePopover.classList.remove('hidden');
        el.modeBadgeBtn.setAttribute('aria-expanded', 'true');
        syncRuleStatus();
      } else {
        closePopover();
      }
    });

    el.unblockTogglePop.addEventListener('change', () => setUnblockEnabled(el.unblockTogglePop.checked));
    el.popZoomOutBtn.addEventListener('click', () => setZoom(prefs.zoom - ZOOM_STEP));
    el.popZoomInBtn.addEventListener('click', () => setZoom(prefs.zoom + ZOOM_STEP));
    el.openSettingsFromPopBtn.addEventListener('click', () => openDrawer('settings'));

    document.addEventListener('click', (e) => {
      if (!el.modePopover.classList.contains('hidden') && !el.modePopover.contains(e.target) && !el.modeBadgeBtn.contains(e.target)) {
        closePopover();
      }
      if (
        el.queueTray &&
        !el.queueTray.classList.contains('hidden') &&
        !el.queueTray.contains(e.target) &&
        !el.autoQueueBar.contains(e.target) &&
        e.target !== el.diagOpenBtn
      ) {
        closeQueueTray();
      }
    });

    // Start Page Search (+ Paste & Go)
    el.startSearchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = el.startSearchInput.value.trim();
      if (val) {
        el.startSearchInput.value = '';
        navigateTo(val);
      }
    });
    el.startSearchInput.addEventListener('paste', (e) => {
      const pastedText = (e.clipboardData && e.clipboardData.getData('text/plain')) || el.startSearchInput.value;
      const reason = evaluateSearchBarPasteBlock(pastedText);
      if (reason) {
        if (prefs.pasteBlockAction === 'block') {
          e.preventDefault();
          showToast(`Paste blocked (${reason})`);
          return;
        }
        if (prefs.pasteAutoGo) showToast(`Auto-Go skipped (${reason})`);
        return;
      }
      if (!prefs.pasteAutoGo) return;
      setTimeout(() => {
        const val = el.startSearchInput.value.trim();
        if (val) {
          el.startSearchInput.value = '';
          navigateTo(val);
        }
      }, 30);
    });

    el.startAddBookmarkBtn.addEventListener('click', () => openBookmarkModal(null));
    el.favAddBtn.addEventListener('click', () => openBookmarkModal(null));
    el.settingsAddBmBtn.addEventListener('click', () => openBookmarkModal(null));
    el.startManageBookmarksBtn.addEventListener('click', () => {
      openDrawer('settings');
      setTimeout(() => el.manageBookmarksCard.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
    });
    el.startViewAllHistoryBtn.addEventListener('click', () => openDrawer('history'));

    // Settings Controls
    el.colorModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        prefs.colorMode = btn.dataset.mode;
        await storageSet(STORAGE_KEYS.prefs, prefs);
        applyPrefs();
      });
    });

    document.querySelectorAll('.theme-dot').forEach((dot) => {
      dot.addEventListener('click', async () => {
        prefs.theme = dot.dataset.themePick;
        await storageSet(STORAGE_KEYS.prefs, prefs);
        applyPrefs();
      });
    });

    el.showFavStripToggle.addEventListener('change', async () => {
      prefs.showFavStrip = el.showFavStripToggle.checked;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      applyPrefs();
    });

    el.compactModeToggle.addEventListener('change', async () => {
      prefs.compactMode = el.compactModeToggle.checked;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      applyPrefs();
    });

    el.zoomSlider.addEventListener('input', () => setZoom(el.zoomSlider.value));
    el.zoomOutBtn.addEventListener('click', () => setZoom(prefs.zoom - ZOOM_STEP, true));
    el.zoomInBtn.addEventListener('click', () => setZoom(prefs.zoom + ZOOM_STEP, true));
    el.zoomPresets.querySelectorAll('.preset-chip').forEach((c) => {
      c.addEventListener('click', () => setZoom(c.dataset.zoom, true));
    });

    el.uaModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => setUaMode(btn.dataset.ua));
    });

    el.pasteAutoGoToggle.addEventListener('change', async () => {
      prefs.pasteAutoGo = el.pasteAutoGoToggle.checked;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      showToast(prefs.pasteAutoGo ? 'Paste & Go enabled' : 'Paste & Go disabled');
    });

    el.pasteAutoGoChatToggle.addEventListener('change', async () => {
      prefs.pasteAutoGoChat = el.pasteAutoGoChatToggle.checked;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      showToast(
        prefs.pasteAutoGoChat
          ? 'Paste Link & Send (AI Chat) ON — URLs only'
          : 'Paste Link & Send (AI Chat) OFF'
      );
    });

    el.autoWatchClipboardToggle.addEventListener('change', async () => {
      prefs.autoWatchClipboard = el.autoWatchClipboardToggle.checked;
      if (prefs.autoWatchClipboard && !alivePort) connectAlivePort();
      await storageSet(STORAGE_KEYS.prefs, prefs);
      renderAutoQueue();
      showToast(
        prefs.autoWatchClipboard
          ? 'Auto-Detect Copied Links ON — copy any URL'
          : 'Auto-Detect Copied Links OFF'
      );
    });

    el.autoWaitAiReadyToggle.addEventListener('change', async () => {
      prefs.autoWaitAiReady = el.autoWaitAiReadyToggle.checked;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      showToast(
        prefs.autoWaitAiReady
          ? 'Will wait while AI is busy / checking'
          : 'Send immediately without waiting'
      );
    });

    el.sendOnceOnlyToggle.addEventListener('change', async () => {
      prefs.sendOnceOnly = el.sendOnceOnlyToggle.checked;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      showToast(
        prefs.sendOnceOnly
          ? 'Each copied link sends only once'
          : 'Re-sending copied links is allowed again'
      );
    });

    el.watchPillToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleQueueTray();
    });

    el.diagOpenBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeOverlays();
      toggleQueueTray(true);
    });

    el.queuePauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (hasChrome && chrome.runtime) {
        chrome.runtime.sendMessage({ type: 'pane:queue-toggle-pause' }).catch(() => {});
      } else {
        autoQueue.paused = !autoQueue.paused;
        autoQueue.status = autoQueue.paused ? 'paused' : 'watching';
        renderAutoQueue();
      }
    });

    el.queueSendNowBtn.addEventListener('click', () => {
      const head = autoQueue.items && autoQueue.items[0];
      if (!head) return;
      if (hasChrome && chrome.runtime) {
        chrome.runtime.sendMessage({ type: 'pane:queue-force-send', itemId: head.id }).catch(() => {});
      }
    });

    el.queueRetryBtn.addEventListener('click', () => {
      const failedItem = (autoQueue.items || []).find((i) => i.failed) || (autoQueue.items || [])[0];
      if (hasChrome && chrome.runtime) {
        chrome.runtime.sendMessage({
          type: 'pane:queue-retry',
          itemId: failedItem ? failedItem.id : '',
        }).catch(() => {});
      } else {
        if (failedItem) {
          failedItem.failed = false;
          failedItem.error = '';
        }
        autoQueue.lastError = null;
        autoQueue.status = autoQueue.items.length ? 'waiting' : 'watching';
        renderAutoQueue();
      }
      showToast('Retrying…');
    });

    el.queueClearBtn.addEventListener('click', () => {
      if (hasChrome && chrome.runtime) {
        chrome.runtime.sendMessage({ type: 'pane:queue-clear' }).catch(() => {});
      } else {
        autoQueue.items = [];
        autoQueue.lastError = null;
        renderAutoQueue();
      }
      showToast('Link queue cleared');
    });

    el.queueClearErrorsBtn.addEventListener('click', () => {
      if (hasChrome && chrome.runtime) {
        chrome.runtime.sendMessage({ type: 'pane:queue-clear-errors' }).catch(() => {});
      } else {
        autoQueue.errorLog = [];
        autoQueue.lastError = null;
        if (autoQueue.status === 'error') autoQueue.status = 'watching';
        renderAutoQueue();
      }
      showToast('Error log cleared');
    });

    // Block List controls
    el.pasteBlockActionGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        prefs.pasteBlockAction = btn.dataset.blockAction === 'block' ? 'block' : 'skip';
        await storageSet(STORAGE_KEYS.prefs, prefs);
        applyPrefs();
        showToast(
          prefs.pasteBlockAction === 'block'
            ? 'Mode: Block Paste completely'
            : 'Mode: Skip Auto-Enter only'
        );
      });
    });

    el.blockCopyToggle.addEventListener('change', async () => {
      prefs.blockCopyOnBlocked = el.blockCopyToggle.checked;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      showToast(prefs.blockCopyOnBlocked ? 'Copy/Cut blocked on listed sites' : 'Copy/Cut allowed');
    });

    el.blockCurrentSiteBtn.addEventListener('click', () => {
      toggleBlockCurrentSite();
    });

    el.blockSiteBtn.addEventListener('click', () => {
      toggleBlockCurrentSite();
    });

    async function setShowBlockBtn(on, source) {
      prefs.showBlockBtn = Boolean(on);
      await storageSet(STORAGE_KEYS.prefs, prefs);
      // Keep every switch in sync (shield popover ↔ settings row)
      if (source !== 'settings') el.showBlockBtnToggle.checked = prefs.showBlockBtn;
      if (source !== 'pop' && el.blockIconPopToggle) el.blockIconPopToggle.checked = prefs.showBlockBtn;
      updateBlockHints();
      showToast(prefs.showBlockBtn ? 'Block icon: ON' : 'Block icon: OFF');
    }

    el.showBlockBtnToggle.addEventListener('change', () => {
      setShowBlockBtn(el.showBlockBtnToggle.checked, 'settings');
    });

    if (el.blockIconPopToggle) {
      el.blockIconPopToggle.addEventListener('change', () => {
        setShowBlockBtn(el.blockIconPopToggle.checked, 'pop');
      });
    }

    el.addBlockSiteBtn.addEventListener('click', async () => {
      if (await addBlockedSite(el.blockSiteInput.value)) el.blockSiteInput.value = '';
    });
    el.blockSiteInput.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (await addBlockedSite(el.blockSiteInput.value)) el.blockSiteInput.value = '';
      }
    });

    el.quickBlockAiRow.querySelectorAll('.mini-pill').forEach((btn) => {
      btn.addEventListener('click', () => addBlockedSite(btn.dataset.blockPreset));
    });

    el.clearBlockSitesBtn.addEventListener('click', () => {
      if (!prefs.pasteBlockSites.length) return;
      requireInlineConfirm(el.clearBlockSitesBtn, 'Confirm?', async () => {
        prefs.pasteBlockSites = [];
        await storageSet(STORAGE_KEYS.prefs, prefs);
        renderBlockLists();
        updateBlockHints();
        showToast('Blocked sites cleared');
      });
    });

    el.addBlockKeywordBtn.addEventListener('click', async () => {
      if (await addBlockedKeywords(el.blockKeywordInput.value)) el.blockKeywordInput.value = '';
    });
    el.blockKeywordInput.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (await addBlockedKeywords(el.blockKeywordInput.value)) el.blockKeywordInput.value = '';
      }
    });

    el.clearBlockKeywordsBtn.addEventListener('click', () => {
      if (!prefs.pasteBlockKeywords.length) return;
      requireInlineConfirm(el.clearBlockKeywordsBtn, 'Confirm?', async () => {
        prefs.pasteBlockKeywords = [];
        await storageSet(STORAGE_KEYS.prefs, prefs);
        renderBlockLists();
        showToast('Blocked words cleared');
      });
    });

    el.searchEngineGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        prefs.searchEngine = btn.dataset.engine;
        await storageSet(STORAGE_KEYS.prefs, prefs);
        applyPrefs();
        showToast(`Search: ${SEARCH_ENGINES[prefs.searchEngine].label}`);
      });
    });

    el.unblockToggle.addEventListener('change', () => setUnblockEnabled(el.unblockToggle.checked));

    el.startupModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        prefs.startupMode = btn.dataset.startup;
        await storageSet(STORAGE_KEYS.prefs, prefs);
        applyPrefs();
      });
    });

    el.customHomeInput.addEventListener('change', async () => {
      const resolved = resolveInputToUrl(el.customHomeInput.value.trim());
      prefs.customHomeUrl = resolved || '';
      el.customHomeInput.value = prefs.customHomeUrl;
      await storageSet(STORAGE_KEYS.prefs, prefs);
      showToast(prefs.customHomeUrl ? 'Custom home URL saved' : 'Cleared custom home URL');
    });

    // Bookmarks Bulk Actions
    el.exportBmBtn.addEventListener('click', exportBookmarksJson);
    el.importBmBtn.addEventListener('click', () => el.importBmFile.click());
    el.importBmFile.addEventListener('change', async () => {
      const file = el.importBmFile.files && el.importBmFile.files[0];
      el.importBmFile.value = '';
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!Array.isArray(parsed)) throw new Error('Invalid format');
        const valid = parsed
          .filter((b) => b && safeHttpUrl(b.url))
          .map((b) => ({
            id: typeof b.id === 'string' ? b.id : 'bm-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
            title: String(b.title || getHost(b.url)).slice(0, 40),
            url: safeHttpUrl(b.url),
            color: /^#[0-9a-fA-F]{6}$/.test(b.color || '') ? b.color : COLOR_SWATCHES[0],
            pinned: b.pinned !== false,
          }));
        if (!valid.length) return showToast('No valid bookmarks found');
        bookmarks = valid;
        await storageSet(STORAGE_KEYS.bookmarks, bookmarks);
        renderBookmarks();
        showToast(`Imported ${valid.length} bookmarks`);
      } catch {
        showToast('Invalid JSON file');
      }
    });

    el.restoreBmBtn.addEventListener('click', () => {
      requireInlineConfirm(el.restoreBmBtn, 'Click to restore', async () => {
        bookmarks = DEFAULT_BOOKMARKS.map((b) => ({ ...b }));
        await storageSet(STORAGE_KEYS.bookmarks, bookmarks);
        renderBookmarks();
        showToast('Default bookmarks restored');
      });
    });

    el.removeAllBmBtn.addEventListener('click', () => {
      if (bookmarks.length === 0) return;
      requireInlineConfirm(el.removeAllBmBtn, 'Confirm remove all', async () => {
        bookmarks = [];
        await storageSet(STORAGE_KEYS.bookmarks, bookmarks);
        renderBookmarks();
        showToast('All bookmarks removed');
      });
    });

    // History & Data Reset
    el.historyFilterInput.addEventListener('input', renderHistoryDrawer);
    el.clearHistoryBtn.addEventListener('click', async () => {
      historyItems = [];
      await storageSet(STORAGE_KEYS.history, historyItems);
      updateCounts();
      renderHistoryDrawer();
      renderRecentHistory();
      showToast('History cleared');
    });

    el.settingsClearHistoryBtn.addEventListener('click', () => {
      requireInlineConfirm(el.settingsClearHistoryBtn, 'Confirm clear', async () => {
        historyItems = [];
        await storageSet(STORAGE_KEYS.history, historyItems);
        updateCounts();
        renderRecentHistory();
        showToast('History cleared');
      });
    });

    el.settingsClearNotesBtn.addEventListener('click', () => {
      requireInlineConfirm(el.settingsClearNotesBtn, 'Confirm clear', async () => {
        notesText = '';
        el.notesTextarea.value = '';
        updateNotesCount();
        await storageSet(STORAGE_KEYS.notes, '');
        showToast('Notes cleared');
      });
    });

    el.resetSettingsBtn.addEventListener('click', () => {
      requireInlineConfirm(el.resetSettingsBtn, 'Confirm reset settings', async () => {
        prefs = { ...DEFAULT_PREFS };
        await storageSet(STORAGE_KEYS.prefs, prefs);
        applyPrefs();
        if (hasChrome && chrome.runtime) {
          await chrome.runtime.sendMessage({ type: 'pane:ensure-rules' }).catch(() => {});
        }
        await syncRuleStatus();
        showToast('Settings reset to defaults');
      });
    });

    // Quick Notes
    el.notesTextarea.addEventListener('input', () => {
      updateNotesCount();
      el.notesStatus.textContent = 'Saving…';
      clearTimeout(notesSaveTimer);
      notesSaveTimer = setTimeout(async () => {
        notesText = el.notesTextarea.value;
        await storageSet(STORAGE_KEYS.notes, notesText);
        el.notesStatus.textContent = 'Auto-saved';
      }, 260);
    });

    el.copyNotesBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(el.notesTextarea.value);
        showToast('Notes copied');
      } catch {
        showToast('Copy failed');
      }
    });

    el.clearNotesBtn.addEventListener('click', () => {
      requireInlineConfirm(el.clearNotesBtn, 'Confirm?', async () => {
        notesText = '';
        el.notesTextarea.value = '';
        updateNotesCount();
        await storageSet(STORAGE_KEYS.notes, '');
        showToast('Notes cleared');
      });
    });

    // Bookmark Modal
    el.closeBookmarkModalBtn.addEventListener('click', closeBookmarkModal);
    el.bmCancelBtn.addEventListener('click', closeBookmarkModal);
    el.bookmarkModal.addEventListener('click', (e) => {
      if (e.target === el.bookmarkModal) closeBookmarkModal();
    });

    el.bmDeleteBtn.addEventListener('click', async () => {
      if (!editingBookmarkId) return;
      const target = bookmarks.find((b) => b.id === editingBookmarkId);
      await deleteBookmark(editingBookmarkId, target ? target.title : 'bookmark');
      closeBookmarkModal();
    });

    el.bookmarkForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const resolved = resolveInputToUrl(el.bmUrlInput.value.trim());
      if (!resolved) return showToast('Enter a valid URL');
      const title = el.bmTitleInput.value.trim() || getHost(resolved);
      const pinned = el.bmPinnedInput.checked;
      if (editingBookmarkId) {
        const idx = bookmarks.findIndex((b) => b.id === editingBookmarkId);
        if (idx >= 0) bookmarks[idx] = { ...bookmarks[idx], title, url: resolved, color: selectedSwatch, pinned };
        showToast('Bookmark updated');
      } else {
        bookmarks.push({ id: 'bm-' + Date.now().toString(36), title, url: resolved, color: selectedSwatch, pinned });
        showToast('Bookmark added');
      }
      await storageSet(STORAGE_KEYS.bookmarks, bookmarks);
      renderBookmarks();
      closeBookmarkModal();
    });

    // Iframe load
    el.browserFrame.addEventListener('load', () => {
      if (!el.frameStage.classList.contains('hidden')) setLoading(false);
    });

    // System dark/light change listener for Auto mode
    if (systemDarkMq && systemDarkMq.addEventListener) {
      systemDarkMq.addEventListener('change', () => {
        if (prefs.colorMode === 'auto') applyPrefs();
      });
    }

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      const mod = e.metaKey || e.ctrlKey;
      const inEditable = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);
      if (mod && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'l')) {
        e.preventDefault();
        focusOmnibox();
      } else if (mod && !inEditable && e.key === '[') {
        e.preventDefault();
        goBack();
      } else if (mod && !inEditable && e.key === ']') {
        e.preventDefault();
        goForward();
      } else if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setZoom(prefs.zoom + ZOOM_STEP, true);
      } else if (mod && e.key === '-') {
        e.preventDefault();
        setZoom(prefs.zoom - ZOOM_STEP, true);
      } else if (mod && e.key === '0') {
        e.preventDefault();
        setZoom(100, true);
      } else if (e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setUnblockEnabled(!prefs.unblockEnabled);
      } else if (e.key === 'Escape') {
        closeOverlays();
      }
    });

    // Listen for background / context menu / content-script toast messages
    if (hasChrome && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'pane:open-url' && msg.url) {
          navigateTo(msg.url);
        } else if (msg.type === 'pane:show-toast' && msg.text) {
          showToast(String(msg.text));
        }
      });
    }

    if (hasChrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[STORAGE_KEYS.autoQueue]) {
          const val = changes[STORAGE_KEYS.autoQueue].newValue;
          if (val && typeof val === 'object') {
            autoQueue = {
              ...autoQueue,
              ...val,
              items: Array.isArray(val.items) ? val.items : [],
              errorLog: Array.isArray(val.errorLog) ? val.errorLog : [],
            };
            renderAutoQueue();
          }
        }
      });
    }

    window.addEventListener('focus', sampleClipboardFallback);
  }

  function formatShortTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      return '';
    }
  }

  function renderAutoQueue() {
    if (!el.autoQueueBar) return;
    const items = Array.isArray(autoQueue.items) ? autoQueue.items : [];
    const errors = Array.isArray(autoQueue.errorLog) ? autoQueue.errorLog : [];
    const hasFailedItem = items.some((i) => i.failed);
    const isError = autoQueue.status === 'error' || hasFailedItem || Boolean(autoQueue.lastError);
    const showPill = Boolean(prefs.autoWatchClipboard) || items.length > 0 || isError;

    el.autoQueueBar.classList.toggle('hidden', !showPill);
    if (!showPill && el.queueTray) closeQueueTray();

    if (el.diagStatusDesc) {
      if (isError && autoQueue.lastError) {
        el.diagStatusDesc.textContent = `Issue: ${autoQueue.lastError.message}`;
      } else if (errors.length > 0) {
        el.diagStatusDesc.textContent = `${errors.length} logged ${errors.length === 1 ? 'event' : 'events'} — tap to view`;
      } else {
        el.diagStatusDesc.textContent = 'Healthy — no errors logged';
      }
    }

    const status = isError
      ? 'error'
      : autoQueue.paused
        ? 'paused'
        : autoQueue.status === 'sending'
          ? 'sending'
          : items.length > 0 || autoQueue.status === 'waiting'
            ? 'waiting'
            : 'watching';

    el.queueStatusDot.className = 'queue-dot ' + status;
    el.trayStatusDot.className = 'queue-dot ' + status;
    el.autoQueueBar.classList.toggle('is-paused', Boolean(autoQueue.paused));
    el.autoQueueBar.classList.toggle('has-error', status === 'error');
    el.autoQueueBar.classList.toggle('is-waiting', status === 'waiting');
    el.queuePauseBtn.title = autoQueue.paused ? 'Resume clipboard watcher' : 'Pause clipboard watcher';

    const pillShort =
      status === 'error'
        ? 'Error'
        : status === 'paused'
          ? 'Paused'
          : status === 'sending'
            ? 'Sending…'
            : status === 'waiting'
              ? autoQueue.waitSeconds >= 3
                ? `Wait ${autoQueue.waitSeconds}s`
                : 'Waiting'
              : 'Watching';
    el.queueStatusText.textContent = pillShort;

    const badgeCount = status === 'error' && items.length === 0 ? errors.length || 1 : items.length;
    el.watchQueueCount.textContent = String(badgeCount);
    el.watchQueueCount.classList.toggle('hidden', badgeCount === 0);

    const waitSuffix =
      status === 'waiting' && autoQueue.waitSeconds >= 3 ? ` (${autoQueue.waitSeconds}s)` : '';
    const countSuffix = items.length > 1 ? ` · ${items.length} queued` : '';
    let trayLabel = autoQueue.statusText || '';
    if (status === 'error' && autoQueue.lastError) {
      trayLabel = autoQueue.lastError.message;
    } else if (autoQueue.paused) {
      trayLabel = items.length ? `Paused · ${items.length} queued` : 'Clipboard watcher paused';
    } else if (items.length > 0) {
      trayLabel = (trayLabel || `Queued ${items[0].host || 'link'}`) + waitSuffix + countSuffix;
    } else if (!trayLabel) {
      trayLabel = prefs.autoWatchClipboard ? 'Watching clipboard for links' : 'Watcher is off';
    }
    el.trayStatusText.textContent = trayLabel;
    el.trayStatusText.title = trayLabel;
    el.watchPillToggleBtn.title = trayLabel;

    el.queueSendNowBtn.classList.toggle('hidden', items.length === 0 || autoQueue.paused);
    el.queueRetryBtn.classList.toggle('hidden', !isError && !hasFailedItem);
    el.queueClearBtn.classList.toggle('hidden', items.length === 0);

    el.queueChips.innerHTML = '';
    el.queueChips.classList.toggle('hidden', items.length === 0);
    items.slice(0, 8).forEach((item, idx) => {
      const chip = document.createElement('span');
      chip.className = 'queue-chip' + (item.failed ? ' failed' : '');
      chip.title = item.failed && item.error ? `${item.error}\n${item.url}` : item.url;
      const hostSpan = document.createElement('span');
      hostSpan.className = 'queue-chip-host';
      hostSpan.textContent = `${idx + 1}. ${item.failed ? '! ' : ''}${item.host || getHost(item.url)}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'queue-chip-del';
      del.textContent = '×';
      del.setAttribute('aria-label', `Remove queued link ${item.host || item.url}`);
      del.addEventListener('click', () => {
        if (hasChrome && chrome.runtime) {
          chrome.runtime.sendMessage({ type: 'pane:queue-skip', itemId: item.id }).catch(() => {});
        } else {
          autoQueue.items = autoQueue.items.filter((i) => i.id !== item.id);
          renderAutoQueue();
        }
      });
      chip.append(hostSpan, del);
      el.queueChips.appendChild(chip);
    });
    if (items.length > 8) {
      const more = document.createElement('span');
      more.className = 'queue-chip';
      more.textContent = `+${items.length - 8} more`;
      el.queueChips.appendChild(more);
    }

    el.queueErrorBox.classList.toggle('hidden', errors.length === 0);
    el.queueErrorCount.textContent = String(errors.length);
    el.queueErrorList.innerHTML = '';
    errors.slice(0, 5).forEach((err) => {
      const row = document.createElement('div');
      row.className = 'queue-error-row';
      const msgCol = document.createElement('div');
      msgCol.className = 'queue-error-msg';
      const main = document.createElement('div');
      main.textContent = err.message || 'Unknown error';
      const meta = document.createElement('div');
      meta.className = 'queue-error-meta';
      meta.textContent = `${err.code || 'error'} · ${formatShortTime(err.ts)}`;
      msgCol.append(main, meta);
      row.appendChild(msgCol);
      if (err.url) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'queue-error-copy';
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', async () => {
          const ok = await safeCopyText(err.url);
          showToast(ok ? 'Link copied' : 'Copy failed');
        });
        row.appendChild(copyBtn);
      }
      el.queueErrorList.appendChild(row);
    });
  }

  function connectAlivePort() {
    if (!hasChrome || !chrome.runtime || !chrome.runtime.connect) return;
    if (portReconnectTimer) {
      clearTimeout(portReconnectTimer);
      portReconnectTimer = null;
    }
    try {
      alivePort = chrome.runtime.connect({ name: 'pane-sidebar-alive' });
      alivePort.onDisconnect.addListener(() => {
        alivePort = null;
        if (prefs.autoWatchClipboard) {
          portReconnectTimer = setTimeout(connectAlivePort, 1200);
        }
      });
    } catch {
      alivePort = null;
    }
  }

  async function sampleClipboardFallback() {
    if (!prefs.autoWatchClipboard || !hasChrome || !navigator.clipboard || !navigator.clipboard.readText) return;
    if (chrome.offscreen && chrome.offscreen.createDocument) return;
    try {
      const text = await navigator.clipboard.readText();
      if (typeof text === 'string') {
        chrome.runtime.sendMessage({ type: 'pane:clipboard-sample', text }).catch(() => {});
      }
    } catch {
      // ignore focus / permission errors
    }
  }

  async function consumePendingUrl() {
    if (!hasChrome || !chrome.storage || !chrome.storage.session) return false;
    try {
      const data = await chrome.storage.session.get(STORAGE_KEYS.pendingUrl);
      const pending = data[STORAGE_KEYS.pendingUrl];
      if (pending && pending.url && Date.now() - (pending.ts || 0) < 15000) {
        await chrome.storage.session.remove(STORAGE_KEYS.pendingUrl);
        navigateTo(pending.url);
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  async function init() {
    const savedPrefs = await storageGet(STORAGE_KEYS.prefs, null);
    if (savedPrefs && typeof savedPrefs === 'object') prefs = { ...DEFAULT_PREFS, ...savedPrefs };
    if (!SEARCH_ENGINES[prefs.searchEngine]) prefs.searchEngine = 'bing';

    const savedBm = await storageGet(STORAGE_KEYS.bookmarks, null);
    if (Array.isArray(savedBm)) bookmarks = savedBm;

    const savedHist = await storageGet(STORAGE_KEYS.history, null);
    if (Array.isArray(savedHist)) historyItems = savedHist;

    const savedNotes = await storageGet(STORAGE_KEYS.notes, '');
    notesText = typeof savedNotes === 'string' ? savedNotes : '';
    el.notesTextarea.value = notesText;
    updateNotesCount();

    const savedQueue = await storageGet(STORAGE_KEYS.autoQueue, null);
    if (savedQueue && typeof savedQueue === 'object') {
      autoQueue = {
        ...autoQueue,
        ...savedQueue,
        items: Array.isArray(savedQueue.items) ? savedQueue.items : [],
        errorLog: Array.isArray(savedQueue.errorLog) ? savedQueue.errorLog : [],
      };
    }

    applyPrefs();
    wireEvents();
    connectAlivePort();

    navStack.push({ url: '' });
    navIndex = 0;
    renderBookmarks();
    renderRecentHistory();
    updateNavControls();

    if (hasChrome && chrome.runtime) {
      await chrome.runtime.sendMessage({ type: 'pane:ensure-rules' }).catch(() => {});
    }
    await syncRuleStatus();

    const openedPending = await consumePendingUrl();
    if (!openedPending) {
      if (prefs.startupMode === 'last') {
        const last = await storageGet(STORAGE_KEYS.lastUrl, '');
        if (last && safeHttpUrl(last)) navigateTo(last);
      } else if (prefs.startupMode === 'custom' && prefs.customHomeUrl && safeHttpUrl(prefs.customHomeUrl)) {
        navigateTo(prefs.customHomeUrl);
      }
    }
  }

  init();
})();
