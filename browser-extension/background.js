// skfiy browser bridge: executes requests from the local skfiy server
// (relayed by the native messaging host) against tabs of this browser.
// Nothing here focuses a window or switches the user's active tab.

const HOST = 'com.skfiy.bridge';
const GROUP_TITLE = 'skfiy';
let port = null;
const requests = new Map();
const tabQueues = new Map();

// Serialize each tab through the bridge, including snapshots and debugger
// leases. Cancellation bypasses this queue and is checked before input.
function dispatchRequest(method, params, control) {
  const key = params.tab_id == null ? 'browser' : Number(params.tab_id);
  const previous = tabQueues.get(key) || Promise.resolve();
  const task = previous.catch(() => {}).then(() => {
    control.check();
    return handle(method, params, control);
  });
  tabQueues.set(key, task);
  const cleanup = () => { if (tabQueues.get(key) === task) tabQueues.delete(key); };
  task.then(cleanup, cleanup);
  return task;
}

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (error) {
    port = null;
    showStatus(false);
    setTimeout(connect, 5000);
    return;
  }
  const connectedPort = port;
  port.onMessage.addListener(async (message) => {
    if (message.method === 'cancel') {
      const request = requests.get(message.params?.request_id);
      if (request) request.cancelled = true;
      return;
    }
    const control = { cancelled: false, port: connectedPort, deadline: message.params?.deadline_at,
      check() { if (this.cancelled || (this.deadline != null && Date.now() >= this.deadline)) throw new Error('Request cancelled or timed out. Input already sent may have taken effect; inspect state before retrying.'); } };
    requests.set(message.id, control);
    let reply;
    try {
      reply = { id: message.id, result: await dispatchRequest(message.method, message.params || {}, control) };
    } catch (error) {
      reply = { id: message.id, error: String((error && error.message) || error) };
    }
    if (requests.get(message.id) === control) requests.delete(message.id);
    if (port === connectedPort && !control.cancelled) connectedPort.postMessage(reply);
  });
  port.onDisconnect.addListener(() => {
    for (const request of requests.values()) if (request.port === connectedPort) request.cancelled = true;
    port = null;
    // The host is missing or restarting; keep trying quietly.
    showStatus(false);
    setTimeout(connect, 5000);
  });
  port.postMessage({ event: 'hello', browser: browserName(), version: chrome.runtime.getManifest().version, snapshotProtocol: 2 });
  showStatus(true);
}

// The toolbar icon shows whether the local skfiy host is reachable.
function showStatus(connected) {
  chrome.action.setTitle({
    title: connected ? 'skfiy: connected' : 'skfiy: not connected (run `skfiy install-browser-bridge`)'
  });
  chrome.action.setBadgeText({ text: connected ? '' : '!' });
  chrome.action.setBadgeBackgroundColor({ color: '#6B7280' });
}

function browserName() {
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const brand = brands.map((b) => b.brand).find((b) => !/Not.?A.?Brand|Chromium/i.test(b));
  return brand || 'Chromium';
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();

// ------------------------------------------------------------ own tabs
// Tabs skfiy opened. Only these get dialog hooks: an alert there must not
// freeze the page the agent is working on, while the user's tabs stay as they are.

async function ownTabs() {
  const { ownTabs: ids = [] } = await chrome.storage.session.get('ownTabs');
  return new Set(ids);
}

async function markOwnTab(tabId) {
  const ids = await ownTabs();
  ids.add(tabId);
  await chrome.storage.session.set({ ownTabs: [...ids] });
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  frameIndex.delete(tabId);
  subframeRevisions.delete(tabId);
  navigationErrors.delete(tabId);
  const ids = await ownTabs();
  if (ids.delete(tabId)) await chrome.storage.session.set({ ownTabs: [...ids] });
});

const navigationErrors = new Map();
chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
  if (frameId === 0) navigationErrors.delete(tabId);
});
chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId, url, error }) => {
  if (frameId === 0 && /^net::ERR_[A-Z0-9_]+$/.test(error) && error !== 'net::ERR_ABORTED') {
    navigationErrors.set(tabId, { url, error });
  }
});

function pageReadError(tab, cause = '') {
  const destination = tab.pendingUrl || tab.url || '';
  const scheme = /^(view-source|chrome|chrome-untrusted|chrome-extension|devtools|edge|brave):/i.exec(destination);
  if (scheme) return `The browser restricts page access on ${scheme[1]}: pages. Use get_app_state to inspect the browser window.`;
  const errorPage = /Frame with ID 0 is showing error page/i.test(cause);
  const accessDenied = /Cannot access (?:a |contents of (?:the )?url)/i.test(cause);
  const failure = navigationErrors.get(tab.id);
  if (failure?.url === destination && (tab.pendingUrl || errorPage || accessDenied)) {
    return `Chrome could not load the main page (${failure.error}).`;
  }
  if (errorPage) return `${cause}. Chrome could not load the main page.`;
  if (accessDenied && !tab.pendingUrl) return cause;
  return null;
}

function pendingNavigation(tab) {
  return tab.pendingUrl ? 'Chrome is still navigating. The destination document is not available yet.' : null;
}

chrome.webNavigation.onCommitted.addListener(async ({ tabId, frameId }) => {
  if (frameId === 0) {
    frameIndex.delete(tabId);
    subframeRevisions.delete(tabId);
  } else if (subframeRevisions.has(tabId)) {
    subframeRevisions.set(tabId, subframeRevisions.get(tabId) + 1);
  }
  if ((await ownTabs()).has(tabId)) await hookDialogs(tabId);
});

async function hookDialogs(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, world: 'MAIN', injectImmediately: true, func: installDialogHooks
  }).catch(() => {});
}

// --------------------------------------------------------------- downloads
// Only downloads skfiy caused are visible to it: started by download_start,
// or from a tab within 15 s of a skfiy action there, from that tab's page.
// The user's own downloads are never listed.

const ACT_WINDOW_MS = 15000;

async function sessionList(key) {
  const stored = await chrome.storage.session.get(key);
  return stored[key] || [];
}

async function noteAct(tab) {
  if (!tab || !tab.url) return;
  const now = Date.now();
  const acts = (await sessionList('recentActs')).filter((a) => now - a.time < ACT_WINDOW_MS);
  acts.push({ tabId: tab.id, url: tab.url, time: now });
  await chrome.storage.session.set({ recentActs: acts });
}

async function markOwnDownload(id) {
  const ids = new Set(await sessionList('ownDownloads'));
  ids.add(id);
  await chrome.storage.session.set({ ownDownloads: [...ids] });
}

function origin(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

chrome.downloads.onCreated.addListener(async (item) => {
  const now = Date.now();
  const starts = await sessionList('pendingStarts');
  if (starts.includes(item.url)) {
    await chrome.storage.session.set({ pendingStarts: starts.filter((url) => url !== item.url) });
    return markOwnDownload(item.id);
  }
  const acts = await sessionList('recentActs');
  const from = item.referrer || '';
  const caused = acts.some((a) => now - a.time < ACT_WINDOW_MS
    && (from === a.url || (from && origin(from) === origin(a.url)) || (!from && origin(item.url) === origin(a.url))));
  if (caused) await markOwnDownload(item.id);
});

function describeDownload(item) {
  return {
    id: item.id, url: item.finalUrl || item.url, path: item.filename || '', state: item.state, error: item.error || null,
    bytes: item.bytesReceived, total: item.totalBytes, exists: item.exists, danger: item.danger, mime: item.mime,
    paused: item.paused, started: item.startTime, ended: item.endTime || null
  };
}

async function ownDownload(id) {
  const ids = new Set(await sessionList('ownDownloads'));
  if (!ids.has(Number(id))) throw new Error(`download ${id} was not started by skfiy (only skfiy's own downloads are visible)`);
  const [item] = await chrome.downloads.search({ id: Number(id) });
  if (!item) throw new Error(`no download ${id}; it was removed from the browser's list`);
  return item;
}

async function listDownloads() {
  const ids = await sessionList('ownDownloads');
  const items = [];
  for (const id of ids) {
    const [item] = await chrome.downloads.search({ id });
    if (item) items.push(describeDownload(item));
  }
  items.sort((a, b) => Date.parse(b.started) - Date.parse(a.started));
  // When skfiy last acted in a tab: a download it caused starts after that.
  const acts = await sessionList('recentActs');
  const lastAct = acts.length ? Math.max(...acts.map((a) => a.time)) : 0;
  return { downloads: items.slice(0, 30), lastAct };
}

async function getDownload({ id }) {
  return describeDownload(await ownDownload(id));
}

async function startDownload({ url, filename }, control) {
  if (!url) throw new Error('url is required');
  const starts = await sessionList('pendingStarts');
  await chrome.storage.session.set({ pendingStarts: [...starts, url] });
  const options = { url, conflictAction: 'uniquify', saveAs: false };
  if (filename) options.filename = filename;
  control.check();
  const id = await chrome.downloads.download(options);
  await markOwnDownload(id);
  return { id };
}

async function cancelDownload({ id }, control) {
  const item = await ownDownload(id);
  control.check();
  if (item.state === 'in_progress') await chrome.downloads.cancel(item.id);
  const [after] = await chrome.downloads.search({ id: item.id });
  return describeDownload(after || item);
}

// ---------------------------------------------------------------- requests

async function handle(method, params, control) {
  if (method !== 'tabs' && (typeof params.session_id !== 'string' || !params.session_id)) {
    throw new Error('Update and restart skfiy: this extension requires session-bound requests. Nothing was done.');
  }
  switch (method) {
    case 'tabs': return listTabs();
    case 'open': return openTab(params, control);
    case 'navigate': return navigate(params, control);
    case 'close': return closeTab(params, control);
    case 'state': return tabState(params, control);
    case 'screenshot': return screenshot(params);
    case 'observe': return observePage(params);
    case 'act': return act(params, control);
    case 'probe': return probe(params);
    case 'downloads': return listDownloads(params);
    case 'download_get': return getDownload(params);
    case 'download_start': return startDownload(params, control);
    case 'download_cancel': return cancelDownload(params, control);
    default: throw new Error(`unknown method ${method}`);
  }
}

async function listTabs() {
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
  const focused = windows.find((w) => w.focused);
  return windows.map((w) => ({
    windowId: w.id,
    focused: w.focused,
    minimized: w.state === 'minimized',
    tabs: w.tabs.map((t) => ({
      id: t.id, title: t.title, url: t.url, active: t.active, groupId: t.groupId,
      loading: t.status === 'loading', userVisible: t.active && w.id === (focused && focused.id)
    }))
  }));
}

async function tabById(tabId) {
  if (tabId == null) throw new Error('tab_id is required (see browser_tabs)');
  try {
    return await chrome.tabs.get(Number(tabId));
  } catch {
    throw new Error(`no tab ${tabId}; call browser_tabs`);
  }
}

async function skfiyGroup(windowId) {
  const groups = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE });
  return groups.length ? groups[0].id : null;
}

async function openTab({ url, tab_id: tabId }, control) {
  if (!url) throw new Error('url is required');
  if (tabId != null) {
    await noteAct({ id: Number(tabId), url });
    control.check();
    frameIndex.delete(Number(tabId));
    const tab = await chrome.tabs.update(Number(tabId), { url });
    await waitForLoad(tab.id, 15000, control);
    return { tabId: tab.id };
  }
  // A background tab in the user's last window, gathered in a "skfiy" group.
  const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  control.check();
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(window ? { windowId: window.id } : {}) });
  await markOwnTab(tab.id);
  control.check();
  await chrome.tabs.update(tab.id, { url });
  await noteAct({ id: tab.id, url });
  try {
    const existing = await skfiyGroup(tab.windowId);
    const groupId = await chrome.tabs.group({ tabIds: [tab.id], ...(existing != null ? { groupId: existing } : {}) });
    if (existing == null) await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'grey' });
  } catch {
    // Tab groups are cosmetic.
  }
  await waitForLoad(tab.id, 15000, control);
  return { tabId: tab.id };
}

async function navigate({ tab_id: tabId, action }, control) {
  const tab = await tabById(tabId);
  control.check();
  frameIndex.delete(tab.id);
  if (action === 'back') await chrome.tabs.goBack(tab.id);
  else if (action === 'forward') await chrome.tabs.goForward(tab.id);
  else if (action === 'reload') await chrome.tabs.reload(tab.id);
  else throw new Error('action must be back, forward, or reload');
  await delay(300);
  await waitForLoad(tab.id, 15000, control);
  return { tabId: tab.id };
}

async function closeTab({ tab_id: tabId }, control) {
  const tab = await tabById(tabId);
  control.check();
  await chrome.tabs.remove(tab.id);
  return { closed: tab.id };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLoad(tabId, timeout = 15000, control) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    control?.check();
    if (!tab || (tab.status === 'complete' && !tab.pendingUrl) || pageReadError(tab)) return;
    await delay(150);
  }
}

async function run(tabId, func, args, frameId = 0) {
  const [result] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args, world: 'ISOLATED', injectImmediately: true });
  if (!result) throw new Error('the page did not answer');
  if (result.error || result.result?.skfiyError) throw new Error(result.result?.skfiyError || result.error.message || String(result.error));
  if (result.result == null) throw new Error('the page action returned no result; inspect browser_state before continuing');
  return result.result;
}

// Element indices across frames: index -> { frameId, local }, per tab. The
// top frame reads same-origin frames itself; cross-origin frames report
// their own elements, which are numbered after the page's.
const frameIndex = new Map();
const subframeRevisions = new Map();

async function tabState({ tab_id: tabId, max_chars: maxChars, locate, session_id }, control) {
  const deadline = Date.now() + 5000;
  await waitForLoad(Number(tabId), 5000, control);
  const tab = await tabById(tabId);
  const restricted = pageReadError(tab) || pendingNavigation(tab);
  if (restricted) throw new Error(restricted);
  const binding = { session_id, snapshot_id: crypto.randomUUID() };
  let frames;
  let subframeRevision;
  for (;;) {
    control.check();
    if (!subframeRevisions.has(tab.id)) subframeRevisions.set(tab.id, 0);
    subframeRevision = subframeRevisions.get(tab.id);
    try {
      frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true }, func: pageSnapshot, args: [maxChars || 30000, Boolean(locate), binding, subframeRevision], world: 'ISOLATED', injectImmediately: true
      });
      control.check();
      break;
    } catch (error) {
      control.check();
      const current = await tabById(tab.id);
      const terminal = pageReadError(current, error.message || String(error)) || pendingNavigation(current);
      if (terminal) throw new Error(terminal);
      // A committed navigation can still lack an injectable frame even
      // when tabs.get says complete. Retry only this read, never input or
      // the navigation that already opened the tab. Error pages and access
      // denials are terminal, not a reason to spin until the RPC expires.
      if (!/^Frame with ID \d+ is not ready\.?$/i.test(error?.message || String(error)) || Date.now() >= deadline) throw error;
      await delay(Math.min(150, deadline - Date.now()));
      if (Date.now() >= deadline) throw error;
    }
  }
  const top = frames.find((f) => f.frameId === 0);
  if (!top || !top.result) throw new Error('the page did not answer');
  const map = [];
  const lines = [];
  const dialogs = [];
  const items = [];
  let truncated = false;
  for (const { frameId, result } of [top, ...frames.filter((f) => f.frameId !== 0)]) {
    if (!result || !result.ownFrame) continue;
    const base = map.length;
    for (const item of result.items || []) {
      if (item.index == null) {
        if (frameId === 0) items.push(item); // Unindexed text needs a point in the top viewport.
        continue;
      }
      const indexed = { ...item, index: item.index + base, parents: item.parents.map(n => n + base) };
      if (frameId !== 0) {
        // The index still routes to the exact element in its frame. Its local
        // rectangle cannot be used as a position in the tab screenshot.
        delete indexed.rect;
        indexed.frameId = frameId;
      }
      items.push(indexed);
    }
    if (frameId !== 0) lines.push(`--- frame ${result.url} ---`);
    for (const line of result.lines) lines.push(line.replace(/^\[(\d+)\]/, (_, n) => `[${Number(n) + base}]`));
    const nested = new Set(result.nestedIndices);
    for (let local = 0; local < result.count; local++) map.push({ frameId, local, topDocument: frameId === 0 && !nested.has(local) });
    dialogs.push(...result.dialogs);
    truncated = truncated || result.truncated;
  }
  frameIndex.set(tab.id, { ...binding, map, subframeRevision });
  const notes = dialogs.map((d) => d.type === 'alert'
    ? `(page dialog) alert ${JSON.stringify(d.message)}, dismissed`
    : `(page dialog) ${d.type} ${JSON.stringify(d.message)}, answered ${JSON.stringify(d.answer)}`);
  return { tabId: tab.id, title: tab.title, url: tab.url, active: tab.active, ...top.result, lines: [...notes, ...lines], truncated,
    items: locate ? items : undefined, ...binding };
}

/// The frame and frame-local index of a page element index.
function locateIndex(tabId, index, binding) {
  const snapshot = frameIndex.get(tabId);
  if (!snapshot || snapshot.session_id !== binding.session_id || snapshot.snapshot_id !== binding.snapshot_id) {
    throw new Error('The tab snapshot expired or was replaced by another session. Call browser_state again; nothing was sent.');
  }
  const entry = index == null ? { frameId: 0, local: null } : snapshot.map[Number(index)];
  if (!entry) throw new Error(`no element ${index}; call browser_state again`);
  // An embedded document can navigate long after the main page is ready.
  // Only main-document indices and an untargeted page scroll are independent
  // of it. Focus, coordinates and both kinds of child references need a read.
  if (snapshot.subframeRevision !== subframeRevisions.get(tabId) && !entry.topDocument && !(index == null && binding.action === 'scroll')) {
    throw new Error('An embedded frame navigated since this snapshot. Call browser_state again; nothing was sent.');
  }
  return entry;
}

async function screenshot(params) {
  const tab = await tabById(params.tab_id);
  locateIndex(tab.id, null, params);
  const before = await run(tab.id, pageGeometry, []);
  const window = await chrome.windows.get(tab.windowId);
  let jpeg, debuggerUsed = false;
  if (tab.active && window.state !== 'minimized' && !params.background) {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
    jpeg = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
    if (!(await tabById(tab.id)).active) throw new Error('The visible tab changed during capture. Read browser_state again.');
  } else if (params.background) {
    const shot = await withDebugger(tab.id, (send) => send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }));
    jpeg = shot.data; debuggerUsed = true;
  } else {
    return { unavailable: 'Only the tab shown in its window can be captured without Chrome\'s debugger.' };
  }
  locateIndex(tab.id, null, params);
  const after = await run(tab.id, pageGeometry, []);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('The page changed during capture. Read browser_state again.');
  return { jpeg, debugger: debuggerUsed, geometry: after };
}

function pageGeometry() {
  const context = globalThis.__skfiyDocument;
  if (!context) return { skfiyError: 'No current page geometry; read browser_state again.' };
  return context.geometry();
}

// Observation never renumbers elements. Another session replacing their
// snapshot is an interruption, not evidence that this action succeeded.
async function observePage(params) {
  const tab = await tabById(params.tab_id);
  const snapshot = frameIndex.get(tab.id);
  if (snapshot && (snapshot.session_id !== params.session_id || snapshot.snapshot_id !== params.snapshot_id)) {
    throw new Error('Another session replaced the page snapshot during verification.');
  }
  let target;
  if (snapshot) target = locateIndex(tab.id, params.index, params);
  if (params.upload_count != null) {
    if (!target || target.local == null) throw new Error('Read the upload control again before attaching files.');
    return run(tab.id, pageAction, [{ ...params, action: 'upload-target', index: target.local }], target.frameId);
  }
  // A plain indexed click needs the bound control's identity for repeat
  // protection. Reading all other renderers here adds no verification.
  if (params.target_only) {
    if (!target || target.local == null) throw new Error('The selected element expired. Read browser_state again.');
    return run(tab.id, pageAction, [{ ...params, action: 'inspect', index: target.local }], target.frameId);
  }
  const frames = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true },
    func: pageObservation, args: [], world: 'ISOLATED', injectImmediately: true });
  frames.sort((a, b) => a.frameId - b.frameId);
  if (!frames.length || !frames.some(f => f.frameId === 0 && f.result)) throw new Error('The page could not be observed.');
  const text = frames.map(f => f.result?.text || '').join('\n');
  const value = target && params.include_target ? await run(tab.id, pageAction, [{ ...params, index: target.local, action: 'inspect' }], target.frameId) : {};
  const latest = await tabById(tab.id);
  return { text, treeText: JSON.stringify(frames.map(f => [f.frameId, f.result])), url: tab.url,
    loading: tab.status !== 'complete' || latest.status !== 'complete' || tab.url !== latest.url, ...value };
}

function pageObservation() {
  const fields = Array.from(document.querySelectorAll('input:not([type=password]),textarea,select,button,[aria-expanded],[aria-checked],[aria-selected]'))
    .slice(0, 3000).filter(el => el.type !== 'password');
  const controls = fields.map(el => [el.tagName, el.id, el.type, el.value, el.checked, el.selectedIndex, el.disabled,
    el.getAttribute('aria-expanded'), el.getAttribute('aria-checked'), el.getAttribute('aria-selected')]);
  return { text: [document.title, document.body?.innerText || '', ...fields.map(el => el.value || '')].join('\n').slice(0, 500000),
    controls, url: location.href };
}

// For browser_wait: whether a text is shown in any frame, and how long the
// page has gone without DOM changes.
async function probe({ tab_id: tabId, text }) {
  const tab = await tabById(tabId);
  const restricted = pageReadError(tab);
  if (restricted) return { loading: true, found: null, terminal: true, reason: restricted };
  const pending = pendingNavigation(tab);
  if (pending) return { loading: true, found: null, reason: pending };
  let frames;
  try {
    frames = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true }, func: pageProbe, args: [String(text || '').toLowerCase()], world: 'ISOLATED', injectImmediately: true
    });
  } catch (error) {
    const cause = error.message || String(error);
    const current = await tabById(tab.id);
    const terminal = pageReadError(current, cause);
    return { loading: true, found: null, reason: terminal || pendingNavigation(current) || cause, terminal: Boolean(terminal) };
  }
  const answers = frames.map((f) => f.result).filter(Boolean);
  const latest = await tabById(tab.id);
  const readable = tab.status === 'complete' && latest.status === 'complete' && !latest.pendingUrl && tab.url === latest.url
    && frames.some(f => f.frameId === 0 && f.result) && answers.length === frames.length;
  return {
    loading: !readable,
    found: readable ? answers.some((a) => a.found) : null,
    quietMs: answers.length ? Math.min(...answers.map((a) => a.quietMs)) : 0,
    reason: readable ? null : 'The page was loading or a frame could not be read.'
  };
}

function pageProbe(text) {
  const quiet = (globalThis.__skfiyQuiet = globalThis.__skfiyQuiet || { last: Date.now() });
  if (!quiet.observer && document.documentElement) {
    quiet.observer = new MutationObserver(() => { quiet.last = Date.now(); });
    quiet.observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }
  let found = false;
  if (text) {
    const fields = Array.from(document.querySelectorAll('input:not([type=password]), textarea')).map((el) => el.value);
    const content = [document.title, (document.body && document.body.innerText) || '', ...fields].join('\n');
    found = content.toLowerCase().includes(text);
  }
  return { found, quietMs: Date.now() - quiet.last };
}

async function act(params, control) {
  const execution = { status: 'not_sent' };
  try { return { ...await sendAction(params, control, execution), action_status: execution.status }; }
  catch (error) { return { action_status: execution.status, error: String(error.message || error) }; }
}

async function sendAction(params, control, execution) {
  const tab = await tabById(params.tab_id);
  const { frameId, local, topDocument } = locateIndex(tab.id, params.index, params);
  const owned = (await ownTabs()).has(tab.id);
  if (owned) await hookDialogs(tab.id);
  if (params.trusted && (frameId !== 0 || (params.action === 'click' && local != null && !topDocument))) {
    throw new Error('trusted input only reaches the page itself, not elements inside a frame; use the default events');
  }
  const inFrame = { ...params, index: local };
  if (params.action === 'hover') inFrame.css = await foreignStyles(tab.id, frameId);
  control.check();
  await run(tab.id, pageAction, [{ ...inFrame, action: 'validate', requested_action: params.action }], frameId);
  const checkTarget = () => {
    control.check();
    locateIndex(tab.id, params.index, params);
  };
  if (params.action !== 'upload-chunk') await noteAct(tab);
  checkTarget();
  if (!params.trusted) execution.status = 'unknown';
  const result = params.trusted ? await trustedAct(tab.id, inFrame, { check: checkTarget }, execution, owned) : await run(tab.id, pageAction, [inFrame, KEY_ALIASES], frameId);
  if (result.refused) {
    execution.status = 'not_sent';
    throw new Error(result.refused);
  }
  execution.status = 'sent';
  if (params.action === 'upload-chunk') return result;
  if (params.action === 'scroll') {
    // Hidden/occluded Chromium defers scroll events and animation frames. A
    // compositor capture delivers a frame so virtual lists can render their
    // new rows before the next snapshot. It never activates a tab or window.
    try {
      await withDebugger(tab.id, (send) => send('Page.captureScreenshot', {
        format: 'jpeg', quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 }
      }));
    } catch (error) {
      throw new Error(`Scroll was requested, but its rendered result could not be refreshed: ${error.message}. Inspect browser_state before continuing.`);
    }
  }
  if (result && result.openInBackground) {
    control.check();
    await openTab({ url: result.openInBackground }, control);
    result.message += ' (opened in a new background tab in the "skfiy" group)';
  }
  await delay(250);
  await waitForLoad(tab.id, 8000, control);
  // Hidden Chromium can leave an animated popup mounted after its value has
  // changed. Give finite popup animations a rendering opportunity before the
  // next snapshot; do not replay the input or activate the tab/window.
  if (['click', 'key', 'select', 'hover'].includes(params.action)) {
    control.check();
    const duration = await run(tab.id, backgroundClosingPopupAnimation, [], frameId);
    if (duration > 0) {
      try {
        control.check();
        await withDebugger(tab.id, async (send) => {
          const frame = () => send('Page.captureScreenshot', {
            format: 'jpeg', quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 }
          });
          control.check();
          await frame();
          await delay(Math.min(duration + 50, 1000));
          control.check();
          await frame();
        });
        result.message += ' (refreshed background popup animation)';
      } catch (error) {
        throw new Error(`Input was sent, but the background popup animation could not be refreshed: ${error.message}. Inspect browser_state before repeating the action.`);
      }
    }
  }
  return result;
}

function backgroundClosingPopupAnimation() {
  if (!document.hidden) return 0;
  // Snapshots also include same-origin frames and shadow roots. A portal may
  // have appeared since that snapshot, so inspect their roots, not old indices.
  const roots = new Set([document]);
  for (const el of globalThis.__skfiy?.elements || []) {
    if (el.isConnected) roots.add(el.getRootNode());
  }
  let duration = 0;
  const times = (value) => value.split(',').map(v => parseFloat(v) * (v.trim().endsWith('ms') ? 1 : 1000));
  for (const root of roots) {
    for (const el of root.querySelectorAll('dialog,[role=dialog],[role=alertdialog],[role=listbox],[role=menu],[popover]')) {
      // Do not focus-emulate an open popup: restoring real focus on detach
      // emits blur, which would dismiss menus that are still being used.
      if (el.getAttribute('data-state') !== 'closed') continue;
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 && rect.height < 1) continue;
      const names = style.animationName.split(','), lengths = times(style.animationDuration), delays = times(style.animationDelay);
      const repeats = style.animationIterationCount.split(',').map(Number);
      for (let i = 0; i < names.length; i++) {
        const repeat = repeats[i % repeats.length], length = lengths[i % lengths.length];
        if (names[i].trim() === 'none' || !Number.isFinite(repeat) || !(length > 0)) continue;
        duration = Math.max(duration, length * repeat + delays[i % delays.length]);
      }
    }
  }
  return Math.min(duration, 1000);
}

// :hover rules in stylesheets from other origins, which the page may not read;
// host permissions let the extension fetch them.
const cssCache = new Map();

async function foreignStyles(tabId, frameId) {
  const hrefs = await run(tabId, unreadableSheets, [], frameId).catch(() => []);
  const texts = [];
  for (const href of (hrefs || []).slice(0, 20)) {
    if (!cssCache.has(href)) {
      const text = await fetch(href, { credentials: 'omit' }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
      cssCache.set(href, text.length < 3000000 ? text : '');
    }
    if (cssCache.get(href)) texts.push(cssCache.get(href));
  }
  return texts;
}

function unreadableSheets() {
  const hrefs = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try { void sheet.cssRules; } catch { if (sheet.href) hrefs.push(sheet.href); }
  }
  return hrefs;
}

// Real input events through Chrome's debugger, for pages that ignore
// synthetic ones. Chrome shows its "is debugging this browser" bar while
// attached, so it is attached only for the one action.
async function withDebugger(tabId, body) {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  try {
    const send = (method, commandParams) => chrome.debugger.sendCommand(target, method, commandParams);
    // A background tab has no input focus; emulate it so key and mouse events land.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    return await body(send);
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

// Key names as skfiy takes them -> KeyboardEvent keys. pageAction gets them as an argument.
const KEY_ALIASES = { return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'Backspace',
  delete: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', space: ' ',
  page_up: 'PageUp', page_down: 'PageDown', home: 'Home', end: 'End' };

const CDP_KEYS = {
  Enter: [13, '\r'], Tab: [9, ''], Backspace: [8, ''], Delete: [46, ''], Escape: [27, ''], ' ': [32, ' '],
  ArrowLeft: [37, ''], ArrowUp: [38, ''], ArrowRight: [39, ''], ArrowDown: [40, ''],
  PageUp: [33, ''], PageDown: [34, ''], Home: [36, ''], End: [35, '']
};

async function cdpKey(send, combo) {
  const parts = String(combo).split('+');
  const raw = parts.pop();
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const modifiers = (mods.has('alt') || mods.has('option') ? 1 : 0) | (mods.has('ctrl') || mods.has('control') ? 2 : 0)
    | (mods.has('cmd') || mods.has('command') || mods.has('super') || mods.has('meta') ? 4 : 0) | (mods.has('shift') ? 8 : 0);
  const key = KEY_ALIASES[raw.toLowerCase()] || raw;
  const [code, named] = CDP_KEYS[key] || [key.toUpperCase().charCodeAt(0), key];
  const text = modifiers & 6 ? '' : named;
  await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, windowsVirtualKeyCode: code, modifiers, text });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code, modifiers });
}

// A coordinate can land inside a child frame. Hold its pending answer only in
// extension worlds until Chrome dispatches the real press to the receiving document.
function prepareTrustedDialog(answer) {
  let state = globalThis.__skfiyTrustedDialog;
  if (!state) {
    state = globalThis.__skfiyTrustedDialog = {};
    window.addEventListener('pointerdown', event => {
      if (!event.isTrusted) return;
      const root = document.documentElement;
      if (state.answer) root.setAttribute('data-skfiy-dialog-answer', JSON.stringify(state.answer));
      else root.removeAttribute('data-skfiy-dialog-answer');
      state.answer = null;
    }, true);
  }
  state.answer = answer;
}

async function trustedAct(tabId, params, control, execution, owned) {
  const tab = await chrome.tabs.get(tabId);
  const window = await chrome.windows.get(tab.windowId);
  control.check();
  if ((params.action === 'click' || params.action === 'key') && (!tab.active || window.state === 'minimized')) {
    // Chrome drops debugger mouse and key events for hidden tabs.
    throw new Error('trusted clicks and keys only reach the tab shown in its window, and this tab is in the background. Use the default events (trusted: false); trusted typing works in any tab.');
  }
  // The checks above cannot dispatch input. Only become uncertain once we
  // may scroll/focus the page or enter the debugger input path.
  execution.status = 'unknown';
  if (params.action === 'click') {
    await run(tabId, pageAction, [{ ...params, action: 'validate' }]);
    const point = params.index == null
      ? { x: Number(params.x), y: Number(params.y) }
      : await run(tabId, pageAction, [{ ...params, action: 'locate' }]);
    await withDebugger(tabId, async (send) => {
      control.check();
      await run(tabId, pageAction, [{ ...params, action: 'validate' }]);
      const answer = params.dialog != null || params.prompt_text != null
        ? { accept: params.dialog !== 'dismiss', text: params.prompt_text ?? null } : null;
      const target = params.index == null ? { tabId, allFrames: true } : { tabId, frameIds: [0] };
      const prepare = value => chrome.scripting.executeScript({
        target, world: 'ISOLATED', injectImmediately: true, func: prepareTrustedDialog, args: [value]
      });
      try {
        if (owned) await prepare(answer);
        control.check();
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
        await run(tabId, pageAction, [{ ...params, action: 'validate' }]);
        control.check();
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      } finally {
        if (owned && answer) await prepare(null).catch(() => {});
      }
    });
    return { message: `Clicked ${params.index == null ? `at (${Math.round(point.x)}, ${Math.round(point.y)})` : `[${params.index}]`} with real input events` };
  }
  if (params.action === 'type') {
    control.check();
    await run(tabId, pageAction, [{ ...params, action: 'focus' }]);
    await withDebugger(tabId, async (send) => {
      await run(tabId, pageAction, [{ ...params, action: 'validate' }]);
      control.check();
      await send('Input.insertText', { text: String(params.text || '') });
      if (params.submit) { control.check(); await cdpKey(send, 'Enter'); }
    });
    return { message: `Typed ${String(params.text || '').length} character(s) with real input events${params.submit ? ' and submitted' : ''}` };
  }
  if (params.action === 'key') {
    control.check();
    if (params.index != null) await run(tabId, pageAction, [{ ...params, action: 'focus', keep: true }]);
    await withDebugger(tabId, async (send) => {
      await run(tabId, pageAction, [{ ...params, action: 'validate' }]);
      control.check();
      return cdpKey(send, params.key);
    });
    return { message: `Pressed ${params.key} with real input events` };
  }
  control.check();
  return run(tabId, pageAction, [params]);
}

// ------------------------------------------------ injected page functions
// pageSnapshot and pageAction run in the extension's isolated world of the
// page, installDialogHooks (below) in the page's own. Each must be
// self-contained: executeScript serializes only the function body.

function pageSnapshot(maxChars, locate, binding, subframeRevision) {
  const context = globalThis.__skfiyDocument ||= { id: crypto.randomUUID(), revision: 0 };
  if (context.subframeRevision !== subframeRevision) {
    context.subframeRevision = subframeRevision;
    context.revision++;
  }
  if (!context.observer) {
    context.changed = records => {
      if (records.some(r => r.type !== 'attributes' || !r.attributeName?.startsWith('data-skfiy-'))) context.revision++;
    };
    context.observer = new MutationObserver(context.changed);
    context.roots = new WeakSet();
    context.scrollers = new Map();
    context.watch = root => {
      if (context.roots.has(root)) return;
      context.roots.add(root);
      context.observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
      // scroll does not bubble, and is not a DOM mutation. Capture it in
      // every visited document/shadow root, including same-origin frames.
      root.addEventListener('scroll', () => { context.revision++; }, true);
    };
    context.watch(document);
    context.geometry = () => {
      context.changed(context.observer.takeRecords());
      // A programmatic scroll may precede delivery of its scroll event.
      // Read positions synchronously at the final input/capture boundary.
      for (const [el, position] of context.scrollers) {
        const next = [el.scrollLeft || 0, el.scrollTop || 0];
        if (next[0] !== position[0] || next[1] !== position[1]) {
          context.revision++;
          context.scrollers.set(el, next);
        }
      }
      const scroller = document.scrollingElement || document.documentElement;
      return { document: context.id, url: location.href, width: innerWidth, height: innerHeight,
        x: scroller.scrollLeft || 0, y: scroller.scrollTop || 0, scale: globalThis.devicePixelRatio || 1, revision: context.revision };
    };
  }
  context.geometry();
  context.scrollers.clear();
  const previous = globalThis.__skfiy;
  const state = globalThis.__skfiy = { ...binding, url: location.href, elements: [], identities: [],
    hovered: previous?.hovered };
  state.editable = el => el && !el.readOnly && !el.matches(':disabled') && (el.isContentEditable || el.tagName === 'TEXTAREA'
    || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(el.type)));
  const lines = [];
  let chars = 0;
  let truncated = false;
  let text = '';
  // With locate: every element and block of text with its box (viewport CSS
  // pixels of the top frame) and the labels of the sections it is in.
  const items = [];
  const parents = [];
  const nestedIndices = [];
  let blockNodes = [];
  // Inside a button or link, text is the control's label, already on its line;
  // lists, rows and scroll areas keep their text.
  let inControl = false;
  const LABELLED_BY_TEXT = new Set(['button', 'submit', 'reset', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'option', 'summary']);

  const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'treeitem']);
  const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TR|UL|TD|TH|BR|LABEL)$/;

  const push = (line) => {
    if (truncated) return;
    if (chars + line.length > maxChars) { truncated = true; return; }
    lines.push(line);
    chars += line.length + 1;
  };
  const offset = (doc) => {
    let x = 0, y = 0;
    let view = doc.defaultView;
    while (view && view !== window && view.frameElement) {
      const r = view.frameElement.getBoundingClientRect();
      x += r.left; y += r.top;
      view = view.frameElement.ownerDocument.defaultView;
    }
    return [x, y];
  };
  const box = (r, doc) => {
    const [x, y] = offset(doc);
    return [Math.round(r.left + x), Math.round(r.top + y), Math.round(r.width), Math.round(r.height)];
  };
  const sectionsOf = (start) => {
    const out = [];
    let node = start;
    while (node && out.length < 5) {
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
      if (!node || node.tagName === 'BODY' || node.tagName === 'HTML') break;
      let label = node.getAttribute('aria-label') || '';
      const labelledBy = node.getAttribute('aria-labelledby');
      if (!label && labelledBy) {
        label = labelledBy.split(/\s+/).map((id) => node.ownerDocument.getElementById(id)).filter(Boolean).map((n) => n.innerText).join(' ');
      }
      if (!label) {
        const heading = node.querySelector(':scope > legend, :scope > summary, :scope > [role=heading], :scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > header > h1, :scope > header > h2, :scope > header > h3, :scope > header > h4');
        if (heading && !heading.contains(start)) label = heading.innerText || '';
      }
      if (label.trim()) out.push(clip(label, 60));
    }
    return out;
  };
  const kindOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.isContentEditable && tag !== 'input' && tag !== 'textarea') return 'editable';
    const role = el.getAttribute('role');
    if (role) return role;
    if (['td', 'th'].includes(tag)) return 'cell';
    if (tag === 'tr') return 'row';
    if (['ul', 'ol'].includes(tag)) return 'list';
    if (tag === 'input') return el.type || 'text';
    if (['button', 'textarea', 'select'].includes(tag)) return tag;
    if (tag === 'a') return 'link';
    if (scrollable(el)) return 'scrollarea';
    return tag;
  };
  const scrollable = (el) => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return /(auto|scroll)/.test(style.overflowY) || /(auto|scroll)/.test(style.overflowX);
  };
  const structural = (el) => {
    const parent = (node) => node.parentElement || node.getRootNode()?.host;
    const closest = (node, selector) => {
      for (let depth = 0; node && depth < 40; depth++, node = parent(node)) if (node.matches(selector)) return node;
      return null;
    };
    const row = closest(el, 'tr,[role=row],li,[role=listitem],[role=option],[role=treeitem]');
    const cell = closest(el, 'td,th,[role=cell],[role=gridcell],[role=rowheader],[role=columnheader]');
    const table = cell && closest(parent(cell), 'table,[role=table],[role=grid],[role=treegrid]');
    const rowLabels = row ? [clip(row.textContent, 1000)].filter(Boolean) : [];
    const columnLabels = [];
    if (cell && table) {
      // Prefer explicit header associations. Do not pair cells across tables.
      for (const id of (cell.getAttribute('headers') || '').split(/\s+/).filter(Boolean)) {
        const header = cell.getRootNode().getElementById?.(id);
        if (header && closest(parent(header), 'table,[role=table],[role=grid],[role=treegrid]') === table)
          columnLabels.push(clip(header.textContent, 200));
      }
      const index = Number(cell.getAttribute('aria-colindex'));
      if (!columnLabels.length && index > 0) {
        for (const header of Array.from(table.querySelectorAll('[role=columnheader]')).slice(0, 200)) {
          if (Number(header.getAttribute('aria-colindex')) === index && closest(parent(header), 'table,[role=table],[role=grid],[role=treegrid]') === table)
            columnLabels.push(clip(header.textContent, 200));
        }
      }
      if (!columnLabels.length && cell.tagName !== 'TH' && table.tagName === 'TABLE' && cell.parentElement?.tagName === 'TR') {
        // Native single-span tables only; spanning layouts need headers/ARIA.
        const rows = Array.from(table.rows).slice(0, 200);
        if (rows.every((r) => Array.from(r.cells).every((c) => c.colSpan === 1 && c.rowSpan === 1))) {
          const header = rows.find((r) => Array.from(r.cells).some((c) => c.tagName === 'TH' && c.scope !== 'row'))?.cells[cell.cellIndex];
          if (header?.tagName === 'TH') columnLabels.push(clip(header.textContent, 200));
        }
      }
    }
    return { identifier: el.id || el.getAttribute('data-testid') || undefined, rowLabels, columnLabels: columnLabels.filter(Boolean) };
  };
  const flush = () => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean) push(clean);
    if (locate && clean && blockNodes.length && items.length < 3000) {
      const first = blockNodes[0], last = blockNodes[blockNodes.length - 1];
      const range = first.ownerDocument.createRange();
      range.setStart(first, 0);
      try { range.setEnd(last, last.length); } catch { range.setEnd(first, first.length); }
      const heading = clean.startsWith('#');
      items.push({ kind: heading ? 'heading' : 'statictext', label: clip(clean.replace(/^#+ /, ''), 200),
        rect: box(range.getBoundingClientRect(), first.ownerDocument), sections: sectionsOf(first.parentElement) });
    }
    text = '';
    blockNodes = [];
  };
  const clip = (value, n) => {
    const v = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return v.length > n ? v.slice(0, n) + '…' : v;
  };
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 && rect.height < 1) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
  };
  // Keep the input's role, identity and value. Styled native controls may
  // expose only their associated label as the visible pointer target.
  const surface = el => {
    const shown = visible(el);
    if (el.tagName === 'INPUT' && ['checkbox', 'radio', 'file'].includes(el.type)) {
      const rect = el.getBoundingClientRect();
      if (!shown || rect.width <= 1 || rect.height <= 1) {
        const label = Array.from(el.labels || []).find(label => visible(label) && !label.closest('[aria-hidden="true"], [inert]'));
        if (label) return label;
      }
    }
    return shown ? el : null;
  };
  state.surface = surface;
  const interactive = (el) => {
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return true;
    if (['BUTTON', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(tag)) return true;
    if (tag === 'INPUT') return el.type !== 'hidden';
    if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) return true;
    const role = el.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick')) return true;
    if (scrollable(el)) return true;
    const tabindex = el.getAttribute('tabindex');
    return tabindex !== null && Number(tabindex) >= 0 && tag !== 'BODY';
  };
  const labelOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)).filter(Boolean).map((n) => n.textContent).join(' ');
      if (text.trim()) return text;
    }
    if (el.labels && el.labels.length) {
      // A label wrapping its control would otherwise swallow the control's text (e.g. every option).
      const text = Array.from(el.labels).map(label => {
        const copy = label.cloneNode(true);
        for (const control of copy.querySelectorAll('select, input, textarea, button, script, style, [aria-hidden="true"]')) control.remove();
        return copy.textContent;
      }).join(' ');
      if (text.trim()) return text;
    }
    if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) return el.value;
    if (el.tagName === 'IMG') return el.alt;
    const inner = el.innerText;
    if (inner && inner.trim()) return inner;
    return el.getAttribute('title') || el.querySelector('svg > title')?.textContent || el.getAttribute('placeholder') || el.getAttribute('name') || '';
  };
  const describe = (el, index) => {
    const tag = el.tagName.toLowerCase();
    const kind = kindOf(el);
    const parts = [`[${index}] ${kind}`];
    const label = clip(labelOf(el), 100);
    if (label) parts.push(JSON.stringify(label));
    if (tag === 'input' || tag === 'textarea') {
      if (['checkbox', 'radio'].includes(el.type)) parts.push(el.checked ? 'checked' : 'unchecked');
      else if (el.type !== 'password') parts.push(`value=${JSON.stringify(clip(el.value, 200))}`);
      else if (el.value) parts.push('value=(hidden)');
      if (el.placeholder && !el.value) parts.push(`placeholder=${JSON.stringify(clip(el.placeholder, 60))}`);
    } else if (tag === 'select') {
      parts.push(`value=${JSON.stringify(clip(el.selectedOptions[0] ? el.selectedOptions[0].text : '', 60))}`);
      parts.push(`options=[${Array.from(el.options).slice(0, 30).map((o) => JSON.stringify(clip(o.text, 30))).join(', ')}]`);
    } else if (kind === 'editable') {
      parts.push(`value=${JSON.stringify(clip(el.innerText, 200))}`);
    } else if (tag === 'a') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) parts.push(`href=${JSON.stringify(clip(href, 80))}`);
      if (el.target === '_blank') parts.push('new-tab');
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (el.getAttribute('aria-expanded')) parts.push(`expanded=${el.getAttribute('aria-expanded')}`);
    if (el.getAttribute('aria-checked') && !['INPUT'].includes(el.tagName)) parts.push(`checked=${el.getAttribute('aria-checked')}`);
    if (el.getAttribute('aria-selected') === 'true') parts.push('selected');
    if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
      parts.push(`scroll=${Math.round(el.scrollTop)}/${el.scrollHeight - el.clientHeight}`);
    }
    if (document.activeElement === el) parts.push('focused');
    return parts.join(' ');
  };
  state.identity = (el) => JSON.stringify([kindOf(el), clip(labelOf(el), 120), structural(el)]);

  const walkFrame = el => {
    // Cross-origin contentDocument is null and is indexed by its own injection.
    if (el.tagName === 'IFRAME' && el.contentDocument?.body) walk(el.contentDocument.body);
  };
  const walk = (node) => {
    if (truncated) return;
    if (node.nodeType === Node.TEXT_NODE) {
      if (inControl) return;
      text += node.textContent;
      if (locate && node.textContent.trim()) blockNodes.push(node);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node;
    context.watch(el.getRootNode());
    if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth || el.scrollTop || el.scrollLeft) {
      context.scrollers.set(el, [el.scrollLeft || 0, el.scrollTop || 0]);
    }
    const tag = el.tagName;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD'].includes(tag)) return;
    if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) return;
    const shown = surface(el);
    if (!shown && el.children.length === 0) return;
    const isControl = shown && interactive(el);
    if (shown && (isControl || (locate && ['cell', 'gridcell', 'row', 'table', 'grid', 'list', 'listbox', 'log'].includes(kindOf(el))))) {
      flush();
      const index = state.elements.length;
      if (el.ownerDocument !== document) nestedIndices.push(index);
      state.elements.push(el);
      state.identities.push(state.identity(el));
      push(describe(el, index));
      if (locate && items.length < 3000) {
        items.push({ index, kind: kindOf(el), label: clip(labelOf(el), 120), rect: box(shown.getBoundingClientRect(), shown.ownerDocument),
          sections: sectionsOf(el), ...structural(el), parents: [...parents], editable: Boolean(state.editable(el)),
          ...(!isControl ? { structuralOnly: true } : {}) });
      }
      if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.isContentEditable) return;
      // Nested controls (a button inside a link) still get their own index.
      parents.push(index);
      const outer = inControl;
      inControl = LABELLED_BY_TEXT.has(kindOf(el));
      for (const child of el.children) walk(child);
      if (el.shadowRoot) for (const child of el.shadowRoot.childNodes) walk(child);
      walkFrame(el);
      inControl = outer;
      parents.pop();
      return;
    }
    const block = BLOCK.test(tag);
    if (block) flush();
    if (/^H[1-6]$/.test(tag)) {
      flush();
      text = '#'.repeat(Number(tag[1])) + ' ';
    }
    if (tag === 'IMG' && el.alt && visible(el)) text += ` [image: ${clip(el.alt, 60)}] `;
    for (const child of el.childNodes) walk(child);
    if (el.shadowRoot) for (const child of el.shadowRoot.childNodes) walk(child);
    walkFrame(el);
    if (block) flush();
  };
  walk(document.body || document.documentElement);
  flush();

  const scroller = document.scrollingElement || document.documentElement;
  const maxScroll = Math.max(0, scroller.scrollHeight - innerHeight);
  // Report this frame on its own unless its parent (same origin) read it already.
  let ownFrame = window === window.top;
  if (!ownFrame) {
    try { ownFrame = !window.parent.document; } catch { ownFrame = true; }
  }
  const root = document.documentElement;
  const dialogs = JSON.parse((root && root.getAttribute('data-skfiy-dialogs')) || '[]');
  if (root) root.removeAttribute('data-skfiy-dialogs');
  return {
    count: state.elements.length,
    nestedIndices,
    items: locate ? items : undefined,
    ownFrame,
    url: location.href,
    dialogs,
    lines,
    truncated,
    geometry: context.geometry(),
    viewport: { width: innerWidth, height: innerHeight },
    scroll: { y: Math.round(scroller.scrollTop), max: Math.round(maxScroll) },
    focused: document.activeElement && document.activeElement !== document.body
      ? state.elements.indexOf(document.activeElement) : -1
  };
}

function pageAction(params, keyAliases = {}) {
  const state = globalThis.__skfiy || { elements: [] };
  const refused = reason => ['click', 'hover', 'type', 'key', 'select', 'scroll', 'upload-chunk', 'upload-commit'].includes(params.action)
    ? { refused: reason } : { skfiyError: reason };
  if (!params.session_id || !params.snapshot_id || state.session_id !== params.session_id || state.snapshot_id !== params.snapshot_id || state.url !== location.href) {
    return refused('The page snapshot expired or belongs to another session. Call browser_state again. Nothing was sent.');
  }
  if (params.coordinate_geometry && JSON.stringify(params.coordinate_geometry) !== JSON.stringify(globalThis.__skfiyDocument?.geometry())) {
    // Compare fields, not object-key order: the native JSON encoder sorts independently.
    const now = globalThis.__skfiyDocument?.geometry();
    if (!now || Object.keys(now).some(key => now[key] !== params.coordinate_geometry[key])) {
      return refused('The screenshot geometry or page content changed. Read browser_state with a screenshot again. Nothing was sent.');
    }
  }
  let outer, hit;
  if (params.index == null && params.x != null && params.y != null) {
    const x = Number(params.x), y = Number(params.y);
    outer = hit = document.elementFromPoint(x, y);
    // Inspect and dispatch on the same control, including inside shadow DOM.
    while (hit) {
      let root = hit.shadowRoot;
      if (!root && hit instanceof HTMLElement) {
        try { root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(hit); } catch { /* no accessible root */ }
      }
      const inner = root?.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!params.trusted && ['IFRAME', 'FRAME'].includes(hit?.tagName)) {
      return refused('This point lands on an embedded frame. Use browser_locate with the name and role of the control inside it, or use its index from browser_state. No input was sent.');
    }
    if (params.coordinate_target != null && (!hit || state.identity?.(hit) !== params.coordinate_target)) {
      return refused('The target at the screenshot coordinate changed. Read browser_state again. Nothing was sent.');
    }
  }
  const { action } = params;
  const pick = () => {
    if (params.index == null) return null;
    const el = state.elements[Number(params.index)];
    if (!el || !el.isConnected) throw new Error(`element ${params.index} is gone; call browser_state again`);
    if (state.identity && state.identities?.[Number(params.index)] !== state.identity(el))
      throw new Error(`element ${params.index} changed or was recycled; locate it again before acting`);
    return el;
  };
  const center = (el) => {
    const rect = el.getBoundingClientRect();
    return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
  };
  const pointer = (el, type, extra) => {
    const init = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, ...center(el), ...extra };
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    return el.dispatchEvent(new Ctor(type, { pointerId: 1, pointerType: 'mouse', isPrimary: true, ...init }));
  };
  const clickPointer = (el, at, nativeClick) => {
    // Selects opened on pointerdown use movement to distinguish choosing an
    // option from releasing the opening press. Keep one position throughout.
    for (const type of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) pointer(el, type, at);
    const down = pointer(el, 'pointerdown', { ...at, buttons: 1 });
    const mouseDown = down && pointer(el, 'mousedown', { ...at, buttons: 1 });
    if (mouseDown && typeof el.focus === 'function') el.focus({ preventScroll: true });
    pointer(el, 'pointerup', { ...at, buttons: 0 });
    if (down) pointer(el, 'mouseup', { ...at, buttons: 0 });
    if (nativeClick && typeof el.click === 'function') el.click(); else pointer(el, 'click', { ...at, detail: 1 });
  };
  const editable = state.editable;
  const fileInputFor = start => {
    const isFile = el => el?.tagName === 'INPUT' && el.type === 'file';
    if (isFile(start)) return start;
    const labelled = start?.closest('label')?.control;
    if (isFile(labelled)) return labelled;
    const controlled = (start?.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean)
      .map(id => start.getRootNode().getElementById(id)).filter(isFile);
    if (controlled.length) return controlled.length === 1 ? controlled[0] : null;
    const boundary = 'form, fieldset, section, dialog, [role=form], [role=dialog], [role=group]';
    const group = start?.closest(boundary);
    for (let node = start, depth = 0; node && !['BODY', 'HTML', 'MAIN'].includes(node.tagName); node = node.parentElement, depth++) {
      if (!group && depth > 4) break;
      const inputs = Array.from(node.querySelectorAll('input[type=file]')).filter(input => input.closest(boundary) === group);
      if (inputs.length) return inputs.length === 1 ? inputs[0] : null;
      if (node === group) break;
    }
    return null;
  };
  const requested = action === 'validate' ? params.requested_action : action;
  let picked, fileInput;
  // The first validation catches ordinary refusals. Repeat it in the same
  // page turn as dispatch because frameworks can replace a control between RPCs.
  try {
    picked = pick();
    if (requested === 'type' && !editable(picked || document.activeElement)) {
      throw new Error('The target is not an editable text field. Use browser_locate to select an input, textarea or editable element.');
    }
    if (requested === 'click' && picked && (picked.matches(':disabled') || picked.closest('[aria-disabled="true"], [inert]') || !state.surface(picked))) {
      throw new Error('The selected control is disabled or no longer visible. Read browser_state again.');
    }
    if (['upload-target', 'upload-chunk', 'upload-commit'].includes(requested)) {
      fileInput = fileInputFor(picked);
      if (!fileInput) throw new Error(`No single file input belongs to element ${params.index}. Locate the file input, its label or its upload button.`);
      if (fileInput.matches(':disabled') || fileInput.closest('[inert]')) throw new Error('The file input is disabled.');
      if ((params.upload_count ?? params.files?.length ?? 1) > 1 && !fileInput.multiple) throw new Error('This file input takes one file at a time.');
      if (params.upload_token != null && (state.uploadTarget?.token !== params.upload_token || state.uploadTarget.input !== fileInput)) {
        throw new Error('The file input changed after it was selected. Locate it again before uploading.');
      }
    }
  } catch (error) {
    return refused(error.message || String(error));
  }
  if (action === 'click') {
    const root = (picked || hit)?.ownerDocument.documentElement;
    if (root && (params.dialog != null || params.prompt_text != null)) {
      root.setAttribute('data-skfiy-dialog-answer', JSON.stringify({ accept: params.dialog !== 'dismiss', text: params.prompt_text }));
    } else root?.removeAttribute('data-skfiy-dialog-answer');
  }
  const setNativeValue = (el, value) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const insertText = (el, text) => {
    el.focus();
    // execCommand keeps undo history and fires trusted beforeinput/input events,
    // which frameworks such as React rely on.
    const before = el.isContentEditable ? el.innerText : el.value;
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch { ok = false; }
    const after = el.isContentEditable ? el.innerText : el.value;
    if (!ok || after === before) {
      if (el.isContentEditable) {
        const selection = getSelection();
        if (!selection.rangeCount || !el.contains(selection.anchorNode)) {
          selection.selectAllChildren(el);
          selection.collapseToEnd();
        }
        const range = selection.getRangeAt(0);
        range.deleteContents();
        range.insertNode(document.createTextNode(text));
        range.collapse(false);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      } else {
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? el.value.length;
        setNativeValue(el, el.value.slice(0, start) + text + el.value.slice(end));
        try { el.setSelectionRange(start + text.length, start + text.length); } catch { /* not a text input */ }
      }
    }
  };
  const key = (el, name, init) => {
    const target = el || document.activeElement || document.body;
    const opts = { key: name, bubbles: true, cancelable: true, composed: true, ...init };
    const proceed = target.dispatchEvent(new KeyboardEvent('keydown', opts));
    if (proceed && name.length === 1) target.dispatchEvent(new KeyboardEvent('keypress', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    return { target, proceed };
  };

  // Script cannot put an element in the :hover state, so the page's :hover
  // rules are copied onto an attribute that marks the hovered chain.
  const applyHoverStyles = (foreign) => {
    const rules = [];
    const convert = (list) => {
      for (const rule of Array.from(list || [])) {
        if (rule.selectorText !== undefined && rule.style) {
          if (rule.selectorText.includes(':hover')) {
            rules.push(`${rule.selectorText.replace(/:hover\b/g, '[data-skfiy-hover]')} { ${rule.style.cssText} }`);
          }
        } else if (rule.media) {
          if (matchMedia(rule.media.mediaText).matches) convert(rule.cssRules);
        } else if (rule.cssRules) {
          convert(rule.cssRules);
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      if (sheet.ownerNode && sheet.ownerNode.id === 'skfiy-hover-style') continue;
      try { convert(sheet.cssRules); } catch { /* another origin: among `foreign` */ }
    }
    for (const text of foreign) {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(text);
        convert(sheet.cssRules);
      } catch { /* not parsable */ }
    }
    let style = document.getElementById('skfiy-hover-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'skfiy-hover-style';
      (document.head || document.documentElement).appendChild(style);
    }
    style.textContent = rules.join('\n');
  };

  try { switch (action) {
    case 'hover': {
      const el = picked ? state.surface(picked) : hit;
      if (!el) throw new Error(params.index != null || params.x == null ? 'index (or x and y) is required' : 'nothing at that point of the viewport');
      if (params.index != null) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const at = params.index != null ? center(el) : { clientX: Number(params.x), clientY: Number(params.y) };
      // The element and its ancestors, across shadow roots.
      const chain = (node) => {
        const list = [];
        for (let n = node; n; n = n.parentElement || (n.parentNode && n.parentNode.host) || null) list.push(n);
        return list;
      };
      const fire = (target, type, bubbles) => pointer(target, type, { ...at, bubbles });
      const before = state.hovered && state.hovered.isConnected ? state.hovered : null;
      const left = before ? chain(before) : [];
      const entered = chain(el);
      if (before && before !== el) {
        fire(before, 'pointerout', true); fire(before, 'mouseout', true);
        for (const n of left.filter((n) => !entered.includes(n))) { fire(n, 'pointerleave', false); fire(n, 'mouseleave', false); }
      }
      if (before !== el) {
        fire(el, 'pointerover', true); fire(el, 'mouseover', true);
        for (const n of entered.filter((n) => !left.includes(n)).reverse()) { fire(n, 'pointerenter', false); fire(n, 'mouseenter', false); }
      }
      fire(el, 'pointermove', true); fire(el, 'mousemove', true);
      for (const n of Array.from(document.querySelectorAll('[data-skfiy-hover]'))) n.removeAttribute('data-skfiy-hover');
      for (const n of entered) n.setAttribute('data-skfiy-hover', '');
      applyHoverStyles(params.css || []);
      state.hovered = el;
      return { message: params.index != null ? `Hovered [${params.index}]` : `Hovered at (${Math.round(at.clientX)}, ${Math.round(at.clientY)}) on <${el.tagName.toLowerCase()}>` };
    }
    case 'inspect': {
      const el = pick() || (params.x != null ? hit : document.activeElement);
      const secret = el?.type === 'password';
      return { label: el?.getAttribute('aria-label') || el?.innerText || el?.getAttribute('placeholder') || '',
        identity: el && state.identity ? state.identity(el) : '',
        value: secret ? null : (el?.value ?? (el?.isContentEditable ? el.innerText : null)), secret };
    }
    case 'validate': {
      return { message: 'snapshot valid' };
    }
    case 'locate': {
      const el = picked && state.surface(picked);
      if (!el) throw new Error('index is required');
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const { clientX: x, clientY: y } = center(el);
      return { x, y };
    }
    case 'focus': {
      const el = pick() || document.activeElement;
      if (!el) throw new Error('nothing to focus');
      el.focus();
      if (params.keep) return { message: 'focused' };
      if (params.clear) {
        if (el.isContentEditable) getSelection().selectAllChildren(el); else if (el.select) el.select();
      } else if (el.isContentEditable) {
        getSelection().selectAllChildren(el); getSelection().collapseToEnd();
      } else {
        try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* not a text input */ }
      }
      return { message: 'focused' };
    }
    case 'click': {
      if (params.index == null && params.x != null && params.y != null) {
        // Coordinates in CSS pixels of the viewport (canvas, maps, custom widgets).
        const target = hit;
        if (!target) throw new Error('nothing at that point of the viewport');
        const at = { clientX: Number(params.x), clientY: Number(params.y) };
        clickPointer(target, at, false);
        const inside = target === outer ? '' : ` inside <${outer.tagName.toLowerCase()}>`;
        return { message: `Clicked at (${Math.round(at.clientX)}, ${Math.round(at.clientY)}) on <${target.tagName.toLowerCase()}>${inside}` };
      }
      const el = picked && state.surface(picked);
      if (!el) throw new Error('index (or x and y) is required');
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const anchor = el.closest('a[href]');
      if (anchor && anchor.target === '_blank' && !anchor.getAttribute('href').startsWith('javascript:')) {
        // A synthetic click cannot open a popup; open the link as a background tab instead.
        return { message: `Link to ${anchor.href}`, openInBackground: anchor.href };
      }
      clickPointer(el, center(el), true);
      return { message: `Clicked [${params.index}]` };
    }
    case 'type': {
      const el = pick() || document.activeElement;
      if (!editable(el)) throw new Error('the target is not a text field; pass the index of an input, textarea, or editable element');
      if (params.clear) {
        el.focus();
        if (el.isContentEditable) {
          getSelection().selectAllChildren(el);
          document.execCommand('delete');
        } else {
          el.select();
          if (!document.execCommand('delete') || el.value) setNativeValue(el, '');
        }
      } else if (params.index != null && document.activeElement !== el) {
        el.focus();
        // Typing into a field by index appends, like clicking at its end.
        if (el.isContentEditable) { getSelection().selectAllChildren(el); getSelection().collapseToEnd(); }
        else { try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ } }
      }
      insertText(el, params.text || '');
      if (params.submit) {
        const { proceed } = key(el, 'Enter', { code: 'Enter', keyCode: 13 });
        if (proceed && el.form) el.form.requestSubmit();
      }
      return { message: `Typed ${String(params.text || '').length} character(s)${params.submit ? ' and submitted' : ''}`, secret: el.type === 'password' };
    }
    case 'select': {
      const el = pick();
      if (!el || el.tagName !== 'SELECT') throw new Error('index must point at a select element');
      const wanted = String(params.option || '').trim().toLowerCase();
      const option = Array.from(el.options).find((o) => o.text.trim().toLowerCase() === wanted || o.value.toLowerCase() === wanted)
        || Array.from(el.options).find((o) => o.text.trim().toLowerCase().includes(wanted));
      if (!option) throw new Error(`no option matches "${params.option}"; options: ${Array.from(el.options).map((o) => o.text).join(', ')}`);
      el.value = option.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { message: `Selected "${option.text}"` };
    }
    case 'key': {
      const el = pick();
      if (el) el.focus();
      const target = el || document.activeElement || document.body;
      const combo = String(params.key || '');
      const parts = combo.split('+');
      const name = parts.pop();
      const mods = new Set(parts.map((p) => p.toLowerCase()));
      const init = {
        metaKey: mods.has('cmd') || mods.has('command') || mods.has('super') || mods.has('meta'),
        ctrlKey: mods.has('ctrl') || mods.has('control'),
        altKey: mods.has('alt') || mods.has('option'),
        shiftKey: mods.has('shift')
      };
      const keyName = keyAliases[name.toLowerCase()] || name;
      const { proceed } = key(target, keyName, { ...init, code: keyName.length === 1 ? `Key${keyName.toUpperCase()}` : keyName });
      // Default actions that synthetic key events do not perform by themselves.
      if (proceed && !init.metaKey && !init.ctrlKey) {
        if (keyName === 'Enter') {
          if (target.tagName === 'TEXTAREA' || target.isContentEditable) insertText(target, '\n');
          else if (['A', 'BUTTON'].includes(target.tagName) ||
                   (target.tagName === 'INPUT' && ['button', 'submit', 'reset', 'image'].includes(target.type))) target.click();
          else if (target.form) target.form.requestSubmit();
        } else if (keyName === 'Backspace' && editable(target)) {
          document.execCommand('delete');
        } else if (keyName === 'Delete' && editable(target)) {
          document.execCommand('forwardDelete');
        } else if (keyName === 'Tab') {
          const focusable = Array.from(document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"]),[contenteditable="true"]'))
            .filter((n) => !n.disabled && n.getClientRects().length);
          const at = focusable.indexOf(target);
          const next = focusable[(at + (init.shiftKey ? -1 : 1) + focusable.length) % focusable.length];
          if (next) next.focus();
        } else if (keyName.length === 1 && editable(target)) {
          insertText(target, keyName);
        } else if (['PageDown', 'PageUp', 'Home', 'End', ' '].includes(keyName) && !editable(target)) {
          const page = innerHeight * 0.85;
          const top = { PageDown: page, ' ': page, PageUp: -page, Home: -1e9, End: 1e9 }[keyName];
          (document.scrollingElement || document.documentElement).scrollBy({ top, behavior: 'instant' });
        }
      } else if (proceed && (init.metaKey || init.ctrlKey) && keyName.toLowerCase() === 'a' && editable(target)) {
        if (target.isContentEditable) getSelection().selectAllChildren(target); else target.select();
      }
      return { message: `Pressed ${combo}` };
    }
    case 'scroll': {
      const el = picked && state.surface(picked);
      if (params.direction === 'to') {
        if (!el) throw new Error('scroll-to needs an element');
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        return { message: 'Scrolled the element into view without changing the active tab or window' };
      }
      const vertical = params.direction === 'up' || params.direction === 'down';
      const doc = el?.ownerDocument || document;
      const root = doc.scrollingElement || doc.documentElement;
      // A button/row inside a scroller means that nearest scroller, not the
      // button itself. At its boundary, stop; never spill into the outer page.
      let scroller = el || root;
      while (scroller !== root) {
        const style = scroller.ownerDocument.defaultView.getComputedStyle(scroller);
        if (/(auto|scroll)/.test(vertical ? style.overflowY : style.overflowX)) break;
        scroller = scroller.parentElement || scroller.getRootNode()?.host || root;
      }
      const size = vertical ? scroller.clientHeight : scroller.clientWidth;
      const sign = params.direction === 'up' || params.direction === 'left' ? -1 : 1;
      const distance = sign * size * 0.85 * (Number(params.pages) || 1);
      const before = vertical ? scroller.scrollTop : scroller.scrollLeft;
      scroller.scrollBy({ top: vertical ? distance : 0, left: vertical ? 0 : distance, behavior: 'instant' });
      const after = vertical ? scroller.scrollTop : scroller.scrollLeft;
      return { message: after === before ? `Scroll boundary reached (${params.direction}); position stayed ${Math.round(after)}`
        : `Scrolled ${params.direction}: ${Math.round(before)} → ${Math.round(after)} px` };
    }
    case 'upload-target': {
      const token = crypto.randomUUID();
      state.uploadTarget = { token, input: fileInput };
      return { upload_token: token, origin: fileInput.ownerDocument.defaultView.origin };
    }
    case 'upload-chunk': {
      // Files arrive in base64 pieces, since native messages are size-limited.
      state.uploads = state.uploads || {};
      state.uploads[params.token] = (state.uploads[params.token] || '') + params.data;
      return { message: `received ${state.uploads[params.token].length} characters` };
    }
    case 'upload-commit': {
      const files = params.files || [{ token: params.token, name: params.name, mime: params.mime }];
      if (params.upload_token && files.some(file => typeof state.uploads?.[file.token] !== 'string')) {
        return { refused: 'The staged file data is missing. No file was attached.' };
      }
      const transfer = new DataTransfer();
      let total = 0;
      for (const file of files) {
        const encoded = (state.uploads || {})[file.token] || '';
        if (state.uploads) delete state.uploads[file.token];
        const binary = atob(encoded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        total += bytes.length;
        transfer.items.add(new File([bytes], file.name, { type: file.mime || 'application/octet-stream' }));
      }
      fileInput.files = transfer.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      const behind = fileInput === picked ? '' : ' (the file input behind it)';
      return { message: `Attached ${files.map((f) => f.name).join(', ')} (${total} bytes) to [${params.index}]${behind}` };
    }
    default:
      throw new Error(`unknown action ${action}`);
  } } catch (error) {
    // Chrome does not consistently propagate exceptions from executeScript.
    // Return them explicitly so the native caller cannot mistake failure for Done.
    return { skfiyError: String(error?.message || error) };
  }
}

// Runs in the page's own world of the agent's tabs: alert, confirm and prompt
// would block the page until someone clicks, so they answer at once and leave
// a note for browser_state. Answers default to OK and the default text.
function installDialogHooks() {
  if (window.__skfiyDialogHooks) return;
  window.__skfiyDialogHooks = true;
  const record = (entry) => {
    const root = document.documentElement;
    if (!root) return;
    const list = JSON.parse(root.getAttribute('data-skfiy-dialogs') || '[]');
    list.push(entry);
    root.setAttribute('data-skfiy-dialogs', JSON.stringify(list.slice(-10)));
  };
  const answer = () => {
    const root = document.documentElement;
    const raw = root && root.getAttribute('data-skfiy-dialog-answer');
    if (root) root.removeAttribute('data-skfiy-dialog-answer');
    return raw ? JSON.parse(raw) : { accept: true };
  };
  window.alert = function (message) {
    record({ type: 'alert', message: String(message ?? '') });
  };
  window.confirm = function (message) {
    const { accept } = answer();
    record({ type: 'confirm', message: String(message ?? ''), answer: accept });
    return accept;
  };
  window.prompt = function (message, value) {
    const { accept, text } = answer();
    const reply = accept ? (text ?? (value ?? '')) : null;
    record({ type: 'prompt', message: String(message ?? ''), answer: reply });
    return reply;
  };
}
