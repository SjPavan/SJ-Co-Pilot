(() => {
  'use strict';

  // Only activate inside SJ Co-Pilot's sidebar panel frames — never in regular Edge tabs.
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return;

  const PREFS_KEY = 'pane.prefs.v1';
  const QUEUE_KEY = 'pane.autoQueue.v1';
  const FRAME_ID = 'f_' + Math.random().toString(36).slice(2, 9);
  const MAX_INSERT_RETRIES = 3;
  const WAIT_WARN_MS = 120000;

  let isSidebarFrame = false;
  let state = {
    pasteAutoGoChat: false,
    autoWatchClipboard: false,
    autoWaitAiReady: true,
    pasteBlockAction: 'skip', // 'skip' (skip auto-enter) | 'block' (block pasting completely)
    blockCopyOnBlocked: false,
    pasteBlockSites: [],
    pasteBlockKeywords: [],
  };

  function isContextAlive() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function applyPrefsObj(obj) {
    if (!obj || typeof obj !== 'object') return;
    state = {
      pasteAutoGoChat: Boolean(obj.pasteAutoGoChat),
      autoWatchClipboard: Boolean(obj.autoWatchClipboard),
      autoWaitAiReady: typeof obj.autoWaitAiReady === 'boolean' ? obj.autoWaitAiReady : true,
      pasteBlockAction: obj.pasteBlockAction === 'block' ? 'block' : 'skip',
      blockCopyOnBlocked: Boolean(obj.blockCopyOnBlocked),
      pasteBlockSites: Array.isArray(obj.pasteBlockSites) ? obj.pasteBlockSites : [],
      pasteBlockKeywords: Array.isArray(obj.pasteBlockKeywords) ? obj.pasteBlockKeywords : [],
    };
  }

  let currentQueue = { items: [], paused: false, forceSendId: '' };
  let activeJobId = '';
  let activeJobStartedAt = 0;
  let lastAutoSentTs = 0;
  let lastMutationTs = 0;
  let mutationCountSinceSend = 0;
  let mutationObserver = null;
  let queuePollTimer = null;
  let lastFocusedInput = null;
  let internalInsertGuard = false;
  let inFlightSend = false;
  let manualWaitTimer = null;
  let warnedLongWaitId = '';
  const insertAttempts = new Map(); // itemId -> count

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

  const BUSY_TEXT_RE =
    /\b(thinking|reasoning|generating|streaming|loading|working on it|analyzing|analysing|browsing|searching(?: the web)?|checking(?: (?:other|more|sources|websites|companies|pages|links|results)){0,2}|fetching|researching|gathering|comparing|looking up|reading sources)\b/i;

  const STOP_EXCLUDE_RE = /\b(video|audio|voice|dictat|record|share|music|mic|non-?stop|desktop)\b/i;

  function teardownAll() {
    stopQueuePoll();
    stopMutationObserver();
    if (manualWaitTimer) {
      clearInterval(manualWaitTimer);
      manualWaitTimer = null;
    }
    activeJobId = '';
    inFlightSend = false;
  }

  function extractPastedText(clipboardData) {
    if (!clipboardData) return '';
    try {
      const plain = clipboardData.getData('text/plain') || '';
      if (plain.trim()) return plain;
      const uriList = clipboardData.getData('text/uri-list') || '';
      if (uriList.trim()) {
        const firstLine = uriList
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line && !line.startsWith('#'));
        if (firstLine) return firstLine;
      }
    } catch {
      return '';
    }
    return '';
  }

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
    const beforePath = trimmed.split(/[/?#]/)[0];
    if (beforePath.includes('@')) return false;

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
    const hasPathOrPort = /[/?#:]/.test(trimmed);
    if (!hasPathOrPort && NON_URL_FILE_EXTS.has(tld)) return false;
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

  function isCurrentSiteBlocked() {
    const curHost = normalizeHost(window.location.hostname);
    if (!curHost || !state.pasteBlockSites.length) return null;
    for (const pattern of state.pasteBlockSites) {
      const p = normalizeHost(pattern);
      if (!p) continue;
      if (curHost === p || curHost.endsWith('.' + p)) return p;
    }
    return null;
  }

  function matchedBlockedKeyword(text) {
    if (!text || !state.pasteBlockKeywords.length) return null;
    const low = String(text).toLowerCase();
    for (const kw of state.pasteBlockKeywords) {
      const clean = String(kw || '').trim().toLowerCase();
      if (clean && low.includes(clean)) return kw;
    }
    return null;
  }

  function isVisible(el) {
    if (!el || !(el instanceof HTMLElement) || !el.isConnected) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return false;
    }
  }

  function isEligibleInput(target) {
    if (!target || !(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    if (tag === 'TEXTAREA') return !target.disabled && !target.readOnly;
    if (tag === 'INPUT') {
      const type = (target.getAttribute('type') || 'text').toLowerCase();
      if (!['text', 'search', 'url'].includes(type)) return false;
      return !target.disabled && !target.readOnly;
    }
    if (target.isContentEditable) return true;
    if (target.closest && target.closest('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]')) {
      return true;
    }
    return false;
  }

  function editableElement(target) {
    if (!target || !(target instanceof HTMLElement)) return null;
    if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') return target;
    let node = target;
    let rootEditable = node.isContentEditable ? node : null;
    while (node && node.parentElement && node.parentElement.isContentEditable) {
      node = node.parentElement;
      rootEditable = node;
    }
    return (
      rootEditable ||
      (target.closest
        ? target.closest('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]')
        : null)
    );
  }

  function getInputValue(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return String(el.value || '');
    return String(el.textContent || '');
  }

  function sendMsg(payload) {
    if (!isContextAlive()) {
      teardownAll();
      return Promise.resolve(null);
    }
    try {
      return Promise.resolve(chrome.runtime.sendMessage(payload)).catch(() => null);
    } catch {
      teardownAll();
      return Promise.resolve(null);
    }
  }

  function notifyToast(text) {
    sendMsg({ type: 'pane:content-toast', text });
  }

  document.addEventListener(
    'focusin',
    (e) => {
      if (!isSidebarFrame || !isContextAlive()) return;
      if (isEligibleInput(e.target)) {
        lastFocusedInput = editableElement(e.target) || e.target;
      }
    },
    true
  );

  // ── Mutation Observer (tracks active AI streaming while queue is running) ──
  function ensureMutationObserver() {
    if (mutationObserver || !document.body) return;
    try {
      mutationObserver = new MutationObserver((records) => {
        if (!isContextAlive()) return teardownAll();
        if (activeJobId === '' && Date.now() - lastAutoSentTs > 60000) return;
        const chatInput = findChatInput();
        for (const rec of records) {
          const tgt = rec.target;
          if (!tgt) continue;
          if (chatInput && (tgt === chatInput || chatInput.contains(tgt))) continue;
          if (rec.type === 'characterData' || rec.addedNodes.length > 0) {
            lastMutationTs = Date.now();
            if (lastAutoSentTs && lastMutationTs > lastAutoSentTs) {
              mutationCountSinceSend += 1;
            }
            break;
          }
        }
      });
      mutationObserver.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    } catch {
      mutationObserver = null;
    }
  }

  function stopMutationObserver() {
    if (mutationObserver) {
      try {
        mutationObserver.disconnect();
      } catch {
        // ignore
      }
      mutationObserver = null;
    }
  }

  // ── AI Chat Input Locator ──────────────────────────────────────────────────
  function scoreChatInput(el) {
    if (!isVisible(el) || !isEligibleInput(el)) return -1;
    const rect = el.getBoundingClientRect();
    if (rect.width < 110 || rect.height < 20) return -1;

    let score = 0;
    const attrs = [
      el.id || '',
      el.getAttribute('name') || '',
      el.getAttribute('data-testid') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || '',
      el.getAttribute('data-placeholder') || '',
      el.className || '',
    ]
      .join(' ')
      .toLowerCase();

    if (el.id === 'prompt-textarea') score += 120;
    if (el.closest('rich-textarea')) score += 90;
    if (/prompt|composer|chat-input|ask-input/.test(attrs)) score += 70;
    if (/(message|ask|follow[\s-]?up|chat|anything|question|prompt)/.test(attrs)) score += 45;
    if (el.tagName === 'TEXTAREA') score += 30;
    if (el.isContentEditable) score += 30;
    if (el.getAttribute('role') === 'textbox') score += 20;
    if (rect.bottom > window.innerHeight * 0.45) score += 25;
    if (rect.width >= 200) score += 15;
    if (el === lastFocusedInput) score += 35;

    if (el.closest('header, nav') && !/chat|ask|prompt/.test(attrs)) score -= 60;
    if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'search') score -= 45;

    return score;
  }

  function findChatInput() {
    const selectors = [
      '#prompt-textarea',
      'rich-textarea [contenteditable="true"]',
      'textarea',
      '[contenteditable="true"]',
      '[contenteditable="plaintext-only"]',
      '[contenteditable=""]',
      '[role="textbox"]',
      'input[type="text"]',
    ];
    const seen = new Set();
    let best = null;
    let bestScore = -1;

    for (const sel of selectors) {
      let list;
      try {
        list = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const node of list) {
        const el = editableElement(node) || node;
        if (seen.has(el)) continue;
        seen.add(el);
        const s = scoreChatInput(el);
        if (s > bestScore) {
          bestScore = s;
          best = el;
        }
      }
    }
    return bestScore >= 20 ? best : null;
  }

  // ── AI Busy / Loading / "Checking other companies" Detector ────────────────
  function findVisibleStopButton() {
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const btn of btns) {
      if (!isVisible(btn)) continue;
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      const testId = (btn.getAttribute('data-testid') || '').toLowerCase();
      const label = (
        (btn.getAttribute('aria-label') || '') +
        ' ' +
        (btn.getAttribute('title') || '')
      )
        .trim()
        .toLowerCase();
      const text = (btn.textContent || '').trim().toLowerCase();

      if (/stop/.test(testId) && !STOP_EXCLUDE_RE.test(testId)) return btn;
      if (/\bstop\b/.test(label) && !STOP_EXCLUDE_RE.test(label)) return btn;
      if (
        (text === 'stop' || text === 'stop generating' || text === 'stop response' || text === 'stop searching') &&
        !STOP_EXCLUDE_RE.test(label)
      ) {
        return btn;
      }
    }
    return null;
  }

  function findBusyStatusElement() {
    const strongSel = [
      '[data-is-streaming="true"]',
      '.result-streaming',
      '[data-testid*="streaming" i]',
      '[data-testid*="thinking-indicator" i]',
      'main [aria-busy="true"]',
      '[role="main"] [aria-busy="true"]',
      '[role="log"] [aria-busy="true"]',
    ];
    for (const sel of strongSel) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const n of nodes) {
        if (isVisible(n)) {
          return { strong: true, reason: 'AI is generating…' };
        }
      }
    }

    const statusSel = [
      '[role="status"]',
      '[aria-live="polite"]',
      '[aria-live="assertive"]',
      '[data-testid*="thinking" i]',
      '[data-testid*="status" i]',
      '[data-testid*="search-status" i]',
      '.thinking',
      '.searching',
      '.generating',
      '[class*="thinking" i]',
      '[class*="shimmer" i]',
      '[class*="loading" i]',
    ];
    for (const sel of statusSel) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const n of nodes) {
        if (!isVisible(n)) continue;
        if (n.closest('nav, header')) continue;
        const txt = String(n.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 160) continue;
        const m = txt.match(BUSY_TEXT_RE);
        if (m) {
          return { strong: false, reason: `AI is ${m[0].toLowerCase()}…` };
        }
      }
    }
    return null;
  }

  function detectAiBusyState(chatEl) {
    const now = Date.now();

    if (findVisibleStopButton()) {
      return { busy: true, reason: 'AI is generating…', strong: true };
    }

    const statusHit = findBusyStatusElement();
    if (statusHit) {
      if (statusHit.strong) {
        return { busy: true, reason: statusHit.reason, strong: true };
      }
      const idleFor = now - (lastMutationTs || lastAutoSentTs || activeJobStartedAt);
      if (idleFor < 15000) {
        return { busy: true, reason: statusHit.reason, strong: false };
      }
    }

    if (lastAutoSentTs && now - lastAutoSentTs < 1800) {
      return { busy: true, reason: 'Waiting for AI response…', strong: true };
    }

    if (mutationCountSinceSend > 0 && lastMutationTs && now - lastMutationTs < 2200) {
      return { busy: true, reason: 'AI is finishing reply…', strong: false };
    }

    if (chatEl && (chatEl.disabled || chatEl.readOnly || chatEl.getAttribute('aria-disabled') === 'true')) {
      return { busy: true, reason: 'Waiting for AI chat box…', strong: true };
    }

    return { busy: false, reason: '', strong: false };
  }

  // ── Composer Send Button & Verified URL Insertion ──────────────────────────
  function findVisibleSendButton(el) {
    const scope =
      el.closest('form') ||
      el.closest('[data-testid*="composer" i], [class*="composer" i], [role="form"]');
    if (!scope) return null;

    const candidates = scope.querySelectorAll(
      'button[data-testid*="send" i]:not([disabled]), button[aria-label*="send" i]:not([disabled]), button[aria-label*="submit" i]:not([disabled]), button[type="submit"]:not([disabled])'
    );
    for (const btn of candidates) {
      if (!isVisible(btn)) continue;
      if (btn.getAttribute('aria-disabled') === 'true') continue;
      const label = (btn.getAttribute('aria-label') || '').toLowerCase();
      if (label.includes('feedback') || label.includes('voice') || label.includes('dictat') || label.includes('stop')) {
        continue;
      }
      return btn;
    }
    return null;
  }

  function triggerEnter(el) {
    if (!el || !el.isConnected) return false;
    if (!getInputValue(el).trim()) return false;

    const sendBtn = findVisibleSendButton(el);
    if (sendBtn) {
      sendBtn.click();
      return true;
    }

    const opts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    const notCanceled = el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));

    const form = el.closest('form');
    if (notCanceled && form && el.tagName === 'INPUT') {
      if (typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit();
        } catch {
          form.submit();
        }
      } else {
        form.submit();
      }
    }
    return true;
  }

  function trySendWithRetry(el, attempt = 0, onDone = null) {
    if (!isContextAlive()) return onDone && onDone(false);
    if (!el || !el.isConnected) {
      if (onDone) onDone(false);
      return;
    }
    try {
      const sendBtn = findVisibleSendButton(el);
      if (sendBtn) {
        sendBtn.click();
        if (onDone) onDone(true);
        return;
      }
      if (attempt < 3) {
        setTimeout(() => trySendWithRetry(el, attempt + 1, onDone), 160);
        return;
      }
      const ok = triggerEnter(el);
      if (onDone) onDone(ok);
    } catch {
      if (onDone) onDone(false);
    }
  }

  function insertUrlIntoChat(el, url) {
    internalInsertGuard = true;
    try {
      el.focus();

      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto =
          el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, url);
        else el.value = url;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: url, inputType: 'insertFromPaste' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return getInputValue(el).includes(url);
      }

      // contenteditable (ProseMirror / TipTap / Lexical / Quill / plain)
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', url);
        const pasteEv = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        el.dispatchEvent(pasteEv);
      } catch {
        // DataTransfer constructor unavailable
      }

      if (!getInputValue(el).includes(url)) {
        try {
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, url);
        } catch {
          // fall through
        }
      }

      if (!getInputValue(el).includes(url)) {
        el.textContent = url;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: url, inputType: 'insertText' }));
      }
      return getInputValue(el).includes(url);
    } catch {
      return false;
    } finally {
      internalInsertGuard = false;
    }
  }

  function markAutoSentNow() {
    lastAutoSentTs = Date.now();
    lastMutationTs = 0;
    mutationCountSinceSend = 0;
  }

  // Verify after sending that the message was accepted (cleared input, Stop btn, or DOM mutation)
  function verifySendAccepted(el, url, prevMutations, attempt, onResult) {
    setTimeout(() => {
      if (!isContextAlive()) return onResult(false, 'context_lost');
      const curVal = el && el.isConnected ? getInputValue(el).trim() : '';
      const cleared = !el || !el.isConnected || !curVal || !curVal.includes(url);
      const started = Boolean(findVisibleStopButton() || findBusyStatusElement() || mutationCountSinceSend > prevMutations);
      if (cleared || started) {
        return onResult(true, '');
      }
      if (attempt < 1 && el && el.isConnected) {
        trySendWithRetry(el, 2, () => {
          verifySendAccepted(el, url, prevMutations, attempt + 1, onResult);
        });
        return;
      }
      onResult(false, 'send_unverified');
    }, 380);
  }

  // ── Auto-Queue Consumer (runs inside sidebar frame hosting AI chat) ────────
  function stopQueuePoll() {
    if (queuePollTimer) {
      clearInterval(queuePollTimer);
      queuePollTimer = null;
    }
  }

  async function tickQueue() {
    if (!isSidebarFrame || !isContextAlive() || inFlightSend) return;
    const head = currentQueue.items && currentQueue.items[0];
    if (!head || currentQueue.paused || head.failed) {
      if (activeJobId) {
        sendMsg({ type: 'pane:queue-release', itemId: activeJobId });
        activeJobId = '';
      }
      stopQueuePoll();
      stopMutationObserver();
      return;
    }

    const chatEl = findChatInput();
    if (!chatEl) {
      if (activeJobId === head.id) {
        sendMsg({ type: 'pane:queue-release', itemId: head.id });
        activeJobId = '';
      }
      // Friendly hint if the main visible frame has no AI chat bar after 8s
      if (
        window.innerWidth >= 200 &&
        window.innerHeight >= 250 &&
        head.addedAt &&
        Date.now() - head.addedAt > 8000
      ) {
        sendMsg({
          type: 'pane:queue-heartbeat',
          itemId: head.id,
          state: 'waiting',
          reason: 'Open an AI chat tab in sidebar',
          waitSeconds: Math.floor((Date.now() - head.addedAt) / 1000),
        });
      }
      return;
    }

    const blockedSite = isCurrentSiteBlocked();
    const blockedKw = matchedBlockedKeyword(head.url);
    if (blockedSite || blockedKw) {
      await sendMsg({ type: 'pane:queue-error', itemId: head.id, code: 'blocked', message: `Skipped blocked link (${blockedSite || `“${blockedKw}”`})`, silent: true });
      await sendMsg({ type: 'pane:queue-skip', itemId: head.id });
      notifyToast(
        blockedSite
          ? `Auto-detect skipped (${blockedSite})`
          : `Auto-detect skipped (“${blockedKw}”)`
      );
      return;
    }

    ensureMutationObserver();

    if (activeJobId !== head.id) {
      const claim = await sendMsg({
        type: 'pane:queue-claim',
        itemId: head.id,
        frameId: FRAME_ID,
        frameUrl: window.location.href,
      });
      if (!claim || !claim.granted) return;
      activeJobId = head.id;
      activeJobStartedAt = Date.now();
    }

    const forceSend = currentQueue.forceSendId === head.id;
    const elapsedMs = Date.now() - activeJobStartedAt;
    const waitSeconds = Math.max(0, Math.floor(elapsedMs / 1000));

    if (!forceSend && state.autoWaitAiReady) {
      const busyInfo = detectAiBusyState(chatEl);
      if (busyInfo.busy) {
        let reason = busyInfo.reason;
        if (elapsedMs >= WAIT_WARN_MS) {
          reason = 'AI busy 2m+ — tap Send to force';
          if (warnedLongWaitId !== head.id) {
            warnedLongWaitId = head.id;
            notifyToast('AI still busy — tap Send to force');
          }
        }
        sendMsg({
          type: 'pane:queue-heartbeat',
          itemId: head.id,
          state: 'waiting',
          reason,
          waitSeconds,
        });
        return;
      }
    }

    const existingText = getInputValue(chatEl).trim();
    if (existingText && existingText !== head.url && !forceSend) {
      sendMsg({
        type: 'pane:queue-heartbeat',
        itemId: head.id,
        state: 'waiting',
        reason: 'Waiting — chat box has draft',
        waitSeconds,
      });
      return;
    }

    // Ready to insert & send with retry & verification!
    inFlightSend = true;
    stopQueuePoll();
    sendMsg({
      type: 'pane:queue-heartbeat',
      itemId: head.id,
      state: 'sending',
      reason: `Sending ${head.host || 'link'}…`,
      waitSeconds: 0,
    });

    const inserted = insertUrlIntoChat(chatEl, head.url);
    if (!inserted) {
      const tries = (insertAttempts.get(head.id) || 0) + 1;
      insertAttempts.set(head.id, tries);
      inFlightSend = false;
      activeJobId = '';
      if (tries >= MAX_INSERT_RETRIES) {
        insertAttempts.delete(head.id);
        await sendMsg({
          type: 'pane:queue-error',
          itemId: head.id,
          code: 'insert_failed',
          message: `Couldn't paste ${head.host || 'link'} — tap Retry`,
          markFailed: true,
          attempts: tries,
        });
      } else {
        await sendMsg({ type: 'pane:queue-release', itemId: head.id });
        startQueuePoll();
      }
      return;
    }

    insertAttempts.delete(head.id);
    const prevMutations = mutationCountSinceSend;
    setTimeout(() => {
      trySendWithRetry(chatEl, 0, (triggered) => {
        if (!triggered) {
          inFlightSend = false;
          activeJobId = '';
          sendMsg({
            type: 'pane:queue-error',
            itemId: head.id,
            code: 'send_failed',
            message: `Couldn't submit ${head.host || 'link'} — press Enter or Retry`,
            markFailed: true,
            attempts: 1,
          });
          return;
        }
        verifySendAccepted(chatEl, head.url, prevMutations, 0, async (accepted) => {
          inFlightSend = false;
          activeJobId = '';
          if (accepted) {
            markAutoSentNow();
            await sendMsg({ type: 'pane:queue-done', itemId: head.id, url: head.url });
          } else {
            await sendMsg({
              type: 'pane:queue-error',
              itemId: head.id,
              code: 'send_unverified',
              message: `Link still in box (${head.host || 'link'}) — tap Retry`,
              markFailed: true,
              attempts: 1,
            });
          }
        });
      });
    }, 180);
  }

  function startQueuePoll() {
    if (queuePollTimer || !isContextAlive()) return;
    tickQueue();
    queuePollTimer = setInterval(tickQueue, 550);
  }

  function syncQueueObj(obj) {
    if (!obj || typeof obj !== 'object') return;
    currentQueue = {
      items: Array.isArray(obj.items) ? obj.items : [],
      paused: Boolean(obj.paused),
      forceSendId: String(obj.forceSendId || ''),
    };
    const head = currentQueue.items[0];
    if (isSidebarFrame && head && !head.failed && !currentQueue.paused) {
      startQueuePoll();
    } else {
      stopQueuePoll();
    }
  }

  async function syncStatus() {
    if (!isContextAlive()) return;
    const resp = await sendMsg({ type: 'pane:is-sidebar-frame' });
    if (resp && resp.isSidebar) {
      isSidebarFrame = true;
      applyPrefsObj(resp);
      try {
        if (chrome.storage && chrome.storage.local) {
          const data = await chrome.storage.local.get(QUEUE_KEY);
          if (data && data[QUEUE_KEY]) syncQueueObj(data[QUEUE_KEY]);
        }
      } catch {
        // ignore
      }
    } else {
      isSidebarFrame = false;
    }
  }

  syncStatus();

  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (!isContextAlive()) return teardownAll();
      if (area !== 'local') return;
      if (changes[PREFS_KEY]) {
        applyPrefsObj(changes[PREFS_KEY].newValue);
      }
      if (changes[QUEUE_KEY]) {
        syncQueueObj(changes[QUEUE_KEY].newValue);
      }
    });
  }

  window.addEventListener('pagehide', () => {
    if (activeJobId) {
      sendMsg({ type: 'pane:queue-release', itemId: activeJobId });
    }
    teardownAll();
  });

  // ── Copy / Cut Block List Guard ────────────────────────────────────────────
  ['copy', 'cut'].forEach((evtName) => {
    document.addEventListener(
      evtName,
      (e) => {
        if (!isSidebarFrame || !state.blockCopyOnBlocked) return;
        const blockedSite = isCurrentSiteBlocked();
        if (!blockedSite) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        notifyToast(`Copy blocked on ${blockedSite}`);
      },
      true
    );
  });

  // ── Manual Paste Guard & URL-Only Paste Link & Send ────────────────────────
  function waitThenSendManual(el, url) {
    if (manualWaitTimer) clearInterval(manualWaitTimer);
    let notified = false;
    const startTs = Date.now();
    const attempt = () => {
      if (!isContextAlive() || !el || !el.isConnected) {
        clearInterval(manualWaitTimer);
        manualWaitTimer = null;
        return;
      }
      if (state.autoWaitAiReady && Date.now() - startTs < 180000) {
        const busy = detectAiBusyState(el);
        if (busy.busy) {
          if (!notified) {
            notifyToast(`Waiting — ${busy.reason}`);
            notified = true;
          }
          return;
        }
      }
      clearInterval(manualWaitTimer);
      manualWaitTimer = null;
      const prevMutations = mutationCountSinceSend;
      trySendWithRetry(el, 0, (ok) => {
        if (!ok) {
          sendMsg({
            type: 'pane:queue-error',
            code: 'manual_send_failed',
            message: 'Manual paste auto-send failed — press Enter',
            url,
            toast: 'Auto-send failed — press Enter',
          });
          return;
        }
        verifySendAccepted(el, url, prevMutations, 0, (accepted) => {
          if (accepted) {
            markAutoSentNow();
            notifyToast('Link auto-sent');
          } else {
            notifyToast('Press Enter to submit link');
          }
        });
      });
    };

    ensureMutationObserver();
    setTimeout(() => {
      if (!isContextAlive()) return;
      if (!state.autoWaitAiReady || !detectAiBusyState(el).busy) {
        const prevMutations = mutationCountSinceSend;
        trySendWithRetry(el, 0, (ok) => {
          if (!ok) {
            notifyToast('Auto-send failed — press Enter');
            return;
          }
          verifySendAccepted(el, url, prevMutations, 0, (accepted) => {
            if (accepted) {
              markAutoSentNow();
              notifyToast('Link auto-sent');
            } else {
              notifyToast('Press Enter to submit link');
            }
          });
        });
        return;
      }
      notifyToast(`Waiting — ${detectAiBusyState(el).reason}`);
      notified = true;
      manualWaitTimer = setInterval(attempt, 550);
    }, 100);
  }

  document.addEventListener(
    'paste',
    (e) => {
      if (!isSidebarFrame || !isContextAlive() || internalInsertGuard) return;
      const target = e.target;
      if (!isEligibleInput(target)) return;

      const pastedText = extractPastedText(e.clipboardData);
      const blockedSite = isCurrentSiteBlocked();
      const blockedKw = matchedBlockedKeyword(pastedText);
      const isBlocked = Boolean(blockedSite || blockedKw);

      if (isBlocked && state.pasteBlockAction === 'block') {
        e.preventDefault();
        e.stopImmediatePropagation();
        notifyToast(
          blockedSite
            ? `Paste blocked on ${blockedSite}`
            : `Paste blocked (“${blockedKw}”)`
        );
        return;
      }

      if (!state.pasteAutoGoChat) return;
      if (!isLikelyUrl(pastedText)) return;

      if (isBlocked) {
        notifyToast(
          blockedSite
            ? `Auto-send skipped (${blockedSite})`
            : `Auto-send skipped (“${blockedKw}”)`
        );
        return;
      }

      const el = editableElement(target) || target;
      waitThenSendManual(el, pastedText.trim());
    },
    true
  );
})();
