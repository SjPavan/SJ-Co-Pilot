'use strict';

// Offscreen document used strictly to read clipboard text when SJ Co-Pilot's
// "Auto-Detect Copied Links" feature is enabled and the sidebar is open.
// Avoids stealing keyboard focus from the sidebar URL bar or embedded chats.
const buffer = document.getElementById('clipboard-buffer');

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  if (msg.type === 'clipboard:read') {
    try {
      if (!buffer) {
        sendResponse({ ok: false, text: '', code: 'offscreen_no_buffer', error: 'Clipboard buffer missing.' });
        return false;
      }
      buffer.value = '';
      buffer.focus();
      buffer.select();
      const ok = document.execCommand('paste');
      if (!ok) {
        buffer.value = '';
        sendResponse({
          ok: false,
          text: '',
          code: 'clipboard_permission',
          error: 'execCommand("paste") returned false — check clipboardRead permission.',
        });
        return false;
      }
      const text = String(buffer.value || '');
      buffer.value = '';
      sendResponse({ ok: true, text });
    } catch (err) {
      try {
        if (buffer) buffer.value = '';
      } catch {
        // ignore
      }
      sendResponse({
        ok: false,
        text: '',
        code: 'clipboard_read_exception',
        error: String(err && err.message ? err.message : err),
      });
    }
    return false;
  }

  return false;
});
