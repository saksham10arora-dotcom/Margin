// Margin background worker.
//
// Every request to the sidecar goes through here, never straight from a web
// page. The sidecar only accepts requests from this extension's own origin,
// so udemy.com (or any site) cannot read your notes off localhost, and pages
// never trigger Chrome's local-network permission prompt.
//
// It also does the three things a content script is not allowed to: capture
// the visible tab, inject a script on demand (Mermaid, loaded only when a note
// has a diagram), and open Margin on a site it was not preinstalled for.

const SIDECAR = 'http://localhost:8766';
const PAGE_SCRIPTS = ['vendor/marked.min.js', 'vendor/katex.min.js', 'vendor/auto-render.min.js', 'boot.js'];

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, status: 0, error: String(e?.message || e) }));
  return true; // async response
});

async function handle(msg, sender) {
  switch (msg?.type) {
    case 'api':
      return sidecarJson(msg.method || 'GET', msg.path, msg.body);
    case 'blob':
      return sidecarDataUrl(msg.path);
    case 'vault-file':
      return sidecarDataUrl(`/vault-files/${String(msg.path).split('/').map(encodeURIComponent).join('/')}`);
    case 'capture-tab':
      return captureTab(sender);
    case 'fetch-text':
      return fetchCaptionText(msg.url);
    case 'lecture-state':
      return rememberLecture(sender.tab?.id, msg);
    case 'close-lecture': {
      const done = await closeLecture(msg); // the note first: a reload would cut it off
      await rememberLecture(sender.tab?.id, {});
      return done;
    }
    case 'open-settings': {
      const hash = typeof msg.hash === 'string' && /^[\w=.-]*$/.test(msg.hash) ? msg.hash : '';
      await chrome.tabs.create({ url: chrome.runtime.getURL('settings.html') + (hash ? `#${hash}` : '') });
      return { ok: true };
    }
    case 'open-library': {
      const hash = typeof msg.hash === 'string' && msg.hash.length < 2000 ? msg.hash : '';
      await openLibrary(hash);
      return { ok: true };
    }
    case 'mute-tab': {
      // Only this tab: Chrome's own "Mute site" would silence every YouTube tab.
      const tab = await chrome.tabs.update(sender.tab.id, { muted: msg.muted !== false });
      return { ok: true, muted: Boolean(tab?.mutedInfo?.muted) };
    }
    case 'tab-muted':
      return { ok: true, muted: Boolean(sender.tab?.mutedInfo?.muted) };
    case 'blind':
      return showBlind(Boolean(msg.on));
    case 'load-mermaid':
      await chrome.scripting.executeScript({
        target: { tabId: sender.tab.id, frameIds: [sender.frameId ?? 0] },
        files: ['vendor/mermaid.min.js'],
      });
      return { ok: true };
    default:
      return { ok: false, error: `unknown message ${msg?.type}` };
  }
}

// What each tab is watching, kept in session storage (it outlives this worker
// going to sleep): closing a tab often gives the page no chance to say
// anything, but this worker hears every tab close, and finishes for it.
async function rememberLecture(tabId, state) {
  if (tabId === undefined) return { ok: false };
  const id = `lecture:${tabId}`;
  if (state?.key) await chrome.storage.session.set({ [id]: { key: state.key, range: state.range, duration: state.duration, write: state.write } });
  else {
    await chrome.storage.session.remove(id);
    await updateFromFolder(); // a panel closed: perhaps nothing is being watched now
  }
  return { ok: true };
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const id = `lecture:${tabId}`;
  const state = (await chrome.storage.session.get(id))[id];
  await chrome.storage.session.remove(id);
  if (state) await closeLecture(state);
  lastUpdateCheck = 0; // a tab closing is the moment to check
  await updateFromFolder();
});

// Margin runs from its folder ("Load unpacked"): ./install.sh puts a new
// version there, but Chrome keeps running the old one until it is reloaded,
// which nobody knows to do. So the worker compares the folder's version with
// its own and reloads itself, only once no tab is watching a lecture: nothing
// in progress is interrupted.
let lastUpdateCheck = 0;
async function updateFromFolder() {
  if (Date.now() - lastUpdateCheck < 30000) return false;
  lastUpdateCheck = Date.now();
  try {
    const res = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' });
    const onDisk = (await res.json()).version;
    if (!onDisk || onDisk === chrome.runtime.getManifest().version) return false;
    const watching = Object.keys(await chrome.storage.session.get(null)).some((k) => k.startsWith('lecture:'));
    if (watching) return false;
    chrome.runtime.reload();
    return true;
  } catch {
    return false; // checked again at the next tab close
  }
}
chrome.runtime.onStartup.addListener(updateFromFolder);

// The tab closed, or Margin's panel: the page cannot wait for anything, so this
// worker, which outlives it, records the last stretch watched and only then
// asks the sidecar to write or update the note. The sidecar decides whether it
// needs it (something new since, and a note you have not edited).
async function closeLecture({ key, range, duration, write }) {
  if (typeof key !== 'string' || !/^[\w.-]+$/.test(key)) return { ok: false };
  const base = `/session/${encodeURIComponent(key)}`;
  if (Array.isArray(range) && range.length === 2 && range.every(Number.isFinite)) {
    await sidecarJson('POST', `${base}/watched`, { start: range[0], end: range[1], duration_sec: duration ?? null });
  }
  if (write) await sidecarJson('POST', `${base}/compose`, { auto: true, if_needed: true });
  return { ok: true };
}

async function sidecarJson(method, path, body) {
  if (typeof path !== 'string' || !path.startsWith('/')) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(SIDECAR + path, {
      method,
      // X-Margin: only Margin's own pages can change its settings (keys, model
      // order); a web page cannot add this header to a request to localhost.
      headers: { 'X-Margin': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null }; // sidecar not running
  }
}

async function sidecarDataUrl(path) {
  try {
    const res = await fetch(SIDECAR + path);
    if (!res.ok) return { ok: false, status: res.status };
    const type = res.headers.get('content-type') || 'application/octet-stream';
    return { ok: true, dataUrl: `data:${type};base64,${toBase64(await res.arrayBuffer())}` };
  } catch {
    return { ok: false, status: 0 };
  }
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// captureVisibleTab is rate-limited by Chrome (about two calls a second) and
// captures whichever tab is visible in the window, so it is only honoured for
// the tab that asked, and only while that tab is the visible one.
let lastCapture = 0;
async function captureTab(sender) {
  const tab = sender.tab;
  if (!tab?.active) return { ok: false, error: 'tab not visible' };
  const wait = 550 - (Date.now() - lastCapture);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCapture = Date.now();
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 88 });
    return { ok: true, dataUrl };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// A lecture Margin can only see by reading the screen gets no slides while its
// tab is out of view. The page itself cannot tell you then (you are looking at
// another tab), so the toolbar button does, on every tab.
async function showBlind(on) {
  await chrome.action.setBadgeText({ text: on ? '!' : '' });
  if (on) await chrome.action.setBadgeBackgroundColor({ color: '#e5566b' });
  await chrome.action.setTitle({ title: on ? 'Margin: no slides while the lecture tab is hidden. Keep it in view.' : 'Margin' });
  return { ok: true };
}

// Only caption files from the platforms Margin knows, not arbitrary URLs a
// page might ask this privileged context to fetch on its behalf.
const CAPTION_HOSTS = /(^|\.)(udemycdn\.com|udemy\.com|coursera\.org|cloudfront\.net|deeplearning\.ai)$/;
async function fetchCaptionText(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return { ok: false }; }
  if (parsed.protocol !== 'https:' || !CAPTION_HOSTS.test(parsed.hostname)) return { ok: false };
  try {
    const res = await fetch(parsed.href);
    return res.ok ? { ok: true, text: await res.text() } : { ok: false, status: res.status };
  } catch {
    return { ok: false };
  }
}

// --- the library: everything you have watched -------------------------------------

async function openLibrary(hash = '') {
  const page = chrome.runtime.getURL('library.html');
  // One library tab is enough: an open one is brought to the front.
  const [open] = await chrome.runtime.getContexts({ contextTypes: ['TAB'] }).then((all) => all.filter((c) => c.documentUrl?.startsWith(page))).catch(() => []);
  if (open && !hash) {
    await chrome.tabs.update(open.tabId, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url: page + (hash ? `#${hash}` : '') });
}

// "mg" in the address bar: the moments that match as you type, or a question
// for the library on Enter.
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
chrome.omnibox.setDefaultSuggestion({ description: 'Ask everything you have watched with Margin: %s' });
chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
  if (text.trim().length < 2) return;
  const res = await sidecarJson('GET', `/shelf/search?q=${encodeURIComponent(text.trim())}`);
  suggest((res.data?.results || []).flatMap((r) => r.moments.slice(0, 2)).filter((m) => m.url).slice(0, 6).map((m) => ({
    content: m.url,
    description: `${xml(m.head || m.title)} <dim>${xml(m.title)}${m.at ? ` at ${m.at}` : ''}</dim>`,
  })));
});
chrome.omnibox.onInputEntered.addListener(async (text, where) => {
  const url = /^https?:\/\//.test(text) ? text : `${chrome.runtime.getURL('library.html')}${text.trim() ? `#q=${encodeURIComponent(text.trim())}` : ''}`;
  if (where === 'currentTab') await chrome.tabs.update({ url });
  else await chrome.tabs.create({ url, active: where === 'newForegroundTab' });
});

// --- opening the panel -----------------------------------------------------------

async function toggle(tab) {
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'margin:toggle' });
  } catch {
    // Not injected on this site yet. The toolbar click grants activeTab, which
    // is exactly the permission needed to add Margin to this one page.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: PAGE_SCRIPTS });
      await chrome.tabs.sendMessage(tab.id, { type: 'margin:toggle' });
    } catch (e) {
      console.warn('Margin cannot run on this page:', e?.message || e);
    }
  }
}

// Chrome only adds content scripts to pages loaded after Margin was installed,
// reloaded or updated, and cuts off the copies already running. Without this,
// a lecture that was open at the time is silently not captured until the page
// is reloaded. Tabs whose copy still answers are left alone.
chrome.runtime.onInstalled.addListener(async () => {
  const matches = chrome.runtime.getManifest().content_scripts.flatMap((c) => c.matches);
  for (const tab of await chrome.tabs.query({ url: matches })) {
    if (tab.discarded) continue; // it loads afresh, with Margin, when you return to it
    const alive = await chrome.tabs.sendMessage(tab.id, { type: 'margin:ping' }).catch(() => null);
    if (alive?.ok) continue;
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: PAGE_SCRIPTS }).catch(() => {});
  }
});

chrome.action.onClicked.addListener(toggle);
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'toggle-panel') toggle(tab);
});
