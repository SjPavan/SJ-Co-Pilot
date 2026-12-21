# SJ Co-Pilot

**A browser inside your browser.** Keep an AI chat, reference page, or any website open in Microsoft Edge's native sidebar while you work in your main tab.

![SJ Co-Pilot overview: Edge with a native sidebar and browser tools](assets/readme/overview.svg)

SJ Co-Pilot is a Manifest V3 extension that renders websites in the browser's own sidebar—not a proxy. Sidebar-only network rules can remove frame-blocking headers so more sites can load; regular browser tabs are not targeted by those rules. Some websites may still restrict embedded views or third-party cookies.

**Version:** 1.7.1 · **Browser:** Microsoft Edge · **Manifest:** V3

[Install](#install-or-update) · [How it works](#how-it-works) · [Features](#whats-included) · [Keyboard shortcuts](#keyboard-shortcuts) · [Privacy](#notes)

## Install or Update

1. Download the repository using **Code → Download ZIP**, then extract it to a permanent folder.
2. In Microsoft Edge, open **`edge://extensions`** and turn on **Developer mode**.
3. Select **Load unpacked** and choose the extracted **`SJ-Co-Pilot-main`** folder—the one containing `manifest.json`.
4. Pin **SJ Co-Pilot** from the Extensions menu, then open it from the toolbar or press **`Alt + Shift + P`**.

To update, replace the files in the loaded folder and select **Reload** on the extension card. Your locally stored bookmarks, notes, history, and settings are preserved.

## How it works

Use the sidebar as a compact browser for AI chats and other sites. When the optional **Auto-Detect Copied Links** setting is enabled, copied URLs can be queued and sent to an AI chat after its current response finishes. Plain text is ignored; the block list and duplicate-send setting still apply.

![Copied-link workflow: detect and validate URLs, apply controls, queue, send, and retry errors](assets/readme/link-workflow.svg)

The clipboard watcher is **off by default**. When enabled, it uses an extension offscreen document while the sidebar is open; it does not take focus from your current tab.

## What's New in v1.7.1
- **Block Icon on/off button** — New **"Block Icon"** switch inside the shield popover (click the shield badge left of the URL bar). One click turns the quick block toggle in the address bar ON/OFF (`Block icon: ON/OFF` toast). Fully synced with **Settings → Paste Block List → Quick Block Icon** — flip either switch and the other follows.

## What's New in v1.7.0
- **Quick Block Icon (address bar)** — New one-click 🚫 toggle next to the URL bar: click to send the current domain straight to the **Paste Block List**, click again to unblock. Shows a rose-tinted active state while the site is blocked. Hideable via **Settings → Paste Block List → Quick Block Icon**.
- **Block settings button is now a toggle** — **"+ Block current"** in Settings no longer dead-ends: once blocked it reads **"✓ Blocked — unblock"** and clicking it removes the domain (same behavior as the address-bar icon).
- **Improved icons** — Redesigned extension icons (16/32/48/128) with a violet glow, higher contrast, and better legibility at 16px; added the missing page favicon.
- **UI & a11y polish** — Visible keyboard focus rings on all buttons/inputs, `prefers-reduced-motion` support (animations disabled for users who ask for it), and the bookmark export filename rebranded to `sj-co-pilot-bookmarks.json`.

## What's New in v1.6.0
- **Send Each Copied Link Only Once** *(ON by default)* — New **Settings → Smart Paste & Search** toggle. The queue remembers every link it auto-sends (last 100). If you copy the same link a second time, it is **skipped instead of re-sent** (one-time toast: `Already sent (host) — skipped`). Turn the toggle off to allow re-sending the same link again.
  - Remembers only links that were **successfully auto-sent** — failed/skipped links can still be re-copied and retried.
  - History is capped at 100 URLs and stored locally in `pane.autoQueue.v1` (upgrades keep all existing settings).

## What's New in v1.5.0
- **Renamed to `SJ Co-Pilot`:** Shortens Edge's side panel title bar from `Pane — Sidebar Browser for Edge` to compact **`SJ Co-Pilot`**.
- **Side-by-Side URL Bar + Clipboard Watcher:** Places the website address bar and the live clipboard watcher status pill (`Watching` / `Wait 8s` / `Error` / `Paused` + queue count badge & pause/resume button) on **one single row**, saving vertical screen space. Click the pill to expand the full Queue & Error Tray.
- **Copy / Paste Error Handling & Stability:**
  - Adaptive polling backoff (`800ms` → `2.5s` → `5s`) and self-healing offscreen clipboard reader on transient disconnects.
  - Escalating 3× URL insertion retry + post-send verification (confirms the chat box cleared or AI activity started before marking a link sent).
  - Never silently drops failed links — marks them failed in the queue with one-click **Retry**, **Copy**, **Send**, **Skip**, and a **Copy / Paste Error Log** (also surfaced under **Settings → Copy / Paste Diagnostics**).
  - Automatic `Extension context invalidated` cleanup, duplicate-send lock, `2m+` busy-wait warning, and automatic port reconnection.

## What's Included

- **Settings & Customization Drawer** (gear icon in header)
  - **Dark / Light / Auto Mode** — Crisp Dark Glass and Light Glass themes, or follow your OS preference automatically, paired with 3 accent tints (**Aurora**, **Slate**, **Dusk**).
  - **Page Size / Zoom (`50%` – `150%`)** — Slider, `−`/`+` buttons, preset chips (`75%`, `90%`, `100%`, `115%`, `125%`), and a clickable header zoom pill whenever zoom is not `100%`. Also accessible via **`Ctrl + -` / `Ctrl + +` / `Ctrl + 0`**.
  - **Site Layout (User-Agent Switcher)** — Switch between **Auto**, **Mobile**, and **Desktop** layouts inside sidebar frames only via `declarativeNetRequest` (great for compact mobile views of X, YouTube, Reddit, etc.).
  - **Paste & Go (Search Bar)** *(ON by default)* — Automatically presses Enter / navigates whenever you paste a URL or query into the address bar or Start Page search bar. Toggleable ON/OFF.
  - **Paste Link & Send (AI Chat — URLs only)** *(OFF by default)* — Optional ON/OFF toggle backed by `content-paste.js` (strictly scoped to sidebar frames via `sender.tab` check — never touches normal Edge tabs). Auto-presses Enter / clicks Send inside AI chat boxes **only when the pasted text is a URL link** (`http://`, `https://`, `www.`, or bare domain/path like `github.com/openai`). **Plain text never auto-sends**, so normal notes and prompts always stay in the box until you send them.
  - **Auto-Detect Copied Links & Smart AI Wait Queue** *(OFF by default)* — Copy any URL from Edge tabs or other apps while SJ Co-Pilot is open and it automatically queues it, pastes it into the open AI chat box, and presses Enter!
    - Uses an MV3 offscreen document (`offscreen.html` / `offscreen.js` with `clipboardRead`) **only while the toggle is ON and the sidebar is open** — never steals focus and closes automatically when you turn it OFF or close the sidebar.
    - **Wait While AI Is Busy / Loading** *(ON by default)* — Automatically detects when the AI is generating, streaming, loading, or **checking other companies/sources** (Stop button, `aria-busy`/streaming markers, status text, and live DOM mutations), holds copied links safely in a FIFO queue (up to 20 links), and sends the next one once the AI finishes.
    - Includes a compact side-by-side **Watcher Pill** with glowing status dot, pause/resume icon, queue badge, and expandable tray (`Send`, `Retry`, `Clear`, domain chips, and error log). Protects any unfinished draft text you've already typed into the AI box.
    - Respects your **Paste Block List** and ignores plain text, emails, filenames, and non-HTTP schemes.
  - **Paste & Copy Block List** — Protect specific websites or sensitive keywords in both the **search bar** and **AI chat bars**:
    - Choose **Skip Auto-Enter** *(allows pasting, skips auto-submit)* or **Block Paste** *(prevents pasting completely)*.
    - Optional **Also Block Copy / Cut** toggle to prevent copying/cutting text on blocked sites inside the sidebar.
    - Add **Blocked Sites / Domains** (exact + subdomains, one-click **`+ Block current`**, or quick-add pills for `chatgpt.com`, `claude.ai`, `gemini.google.com`, `copilot.microsoft.com`, `perplexity.ai`).
    - Add **Blocked Words / Patterns** (comma-separated supported, e.g. `password, sk-, otp`) — any paste containing a blocked term is skipped or blocked automatically.
  - **Compact Header & Show/Hide Favorites Bar** toggles.
  - **Startup Behavior** — Open **Start Page**, reopen **Last Site**, or launch a **Custom URL**.
  - **Frame Unblock Toggle** — Strip `X-Frame-Options`, `Frame-Options`, `CSP`, and `COEP/COOP/CORP` headers for sidebar frames only.
  - **Bookmarks Manager** — Pin/unpin, edit, **remove individual bookmarks**, **Remove All** (with inline confirmation), **Restore Defaults**, **Export JSON**, and **Import JSON**. Quick hover `×` remove buttons also appear on Start Page bookmark cards.
- **Quick Notes Scratchpad** (pencil icon) — Auto-saved sidebar notepad with Copy, Clear, and live character count.
- **Essential Browser Controls** — Back/Forward/Reload(Stop)/Home, **Open current Edge tab in sidebar**, smart omnibox with autocomplete, copy URL, pop out in full tab (`↗`), search engine switcher (**Bing**, **Google**, **DDG**, **Wikipedia**), and searchable grouped History.
- **Right-Click Context Menus** — Open current page, open link, or search selected text directly in SJ Co-Pilot.

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt + Shift + P` | Toggle SJ Co-Pilot (global Edge shortcut) |
| `Ctrl/Cmd + K` or `L` | Focus address / search bar |
| `Ctrl/Cmd + [` / `]` | Back / Forward |
| `Ctrl/Cmd + +` / `−` / `0` | Zoom in / Zoom out / Reset to 100% |
| `Alt + P` | Toggle Frame Unblock on/off |
| `Esc` | Close open popover, tray, drawer, or modal |

## Notes

- **Privacy:** All settings, bookmarks, notes, error logs, and history stay strictly inside your browser (`chrome.storage.local`). Zero analytics, zero external servers, zero remotely hosted code.
- **Existing settings preserved:** Internal storage keys stay compatible so reloading over previous versions keeps all your bookmarks, notes, history, and block list intact.
- **Third-party cookies / logins:** Sites that block cross-origin cookies under strict Tracking Prevention or require popup OAuth windows can be opened in a full tab with **`↗`**.
- **Clipboard permission (`clipboardRead` + `offscreen`):** Solely powers the opt-in **Auto-Detect Copied Links** toggle. The offscreen document is created only while the toggle is ON and SJ Co-Pilot is open, baseline-seeds your existing clipboard so old links aren't sent, ignores non-URL text, and closes automatically when you turn it OFF or close the sidebar.
