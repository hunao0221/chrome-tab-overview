import { autoPreviewKey, browserWindows, canPreview, overviewUrl, passivePreviewSetting,
  previewKey, recentTabsKey, websiteAccess, withTimeout } from './shared.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let lastCapture = -Infinity;
let captureQueue = Promise.resolve();
let passiveTimer;
let overviewOpening = false;
let batch;
let nextBatch;
let grantCleanup;
let focusedWindowId;
let recentTabs;
let recentUpdates = Promise.resolve();

chrome.action.onClicked.addListener((tab) => {
  void openOverview(tab).catch(console.warn);
});
chrome.runtime.onStartup.addListener(initializeSession);
chrome.runtime.onInstalled.addListener(initializeSession);
chrome.storage.local.onChanged.addListener((changes) => {
  const setting = changes[autoPreviewKey];
  if (setting?.oldValue && !setting.newValue) void releaseUnusedWebsiteAccess().catch(console.warn);
});
chrome.permissions.onRemoved.addListener(({ origins }) => {
  if (origins?.includes('<all_urls>')) void chrome.storage.local.remove(autoPreviewKey).catch(console.warn);
});
chrome.permissions.onAdded.addListener(({ origins }) => {
  if (!origins?.includes('<all_urls>')) return;
  clearTimeout(grantCleanup);
  // The page can close while Chrome's permission prompt is still open.
  grantCleanup = setTimeout(() => {
    if (!batch) void releaseUnusedWebsiteAccess().catch(console.warn);
  }, 5000);
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  focusedWindowId = windowId;
  if (windowId === chrome.windows.WINDOW_ID_NONE) clearTimeout(passiveTimer);
  else {
    if (!batch && !overviewOpening) rememberTab(chrome.windows.get(windowId, { populate: true }).then(activeNormalTab));
    schedulePassivePreview();
  }
});
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const knownFocus = focusedWindowId !== undefined;
  if (!batch && !overviewOpening && (!knownFocus || focusedWindowId === windowId)) {
    rememberTab(chrome.windows.get(windowId).then((win) => {
      if (win.type === 'normal' && !win.incognito && (knownFocus || win.focused)) return tabId;
    }));
  }
  schedulePassivePreview();
});
chrome.tabs.onRemoved.addListener((tabId) => void chrome.storage.session.remove(previewKey(tabId)));
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if ((change.status === 'complete' || change.url) && tab.status === 'complete' && tab.active && canPreview(tab)) {
    schedulePassivePreview();
  }
});
chrome.tabs.onReplaced.addListener((_added, removed) => {
  void chrome.storage.session.remove(previewKey(removed));
});

function activeNormalTab(win) {
  if (win.type === 'normal' && !win.incognito) return win.tabs.find((tab) => tab.active)?.id;
}

function initializeSession() {
  rememberTab(chrome.windows.getLastFocused({ populate: true }).then(activeNormalTab));
  void releaseUnusedWebsiteAccess().catch(console.warn);
}

function rememberTab(candidate) {
  // Keep foreground events ordered even when their Chrome API queries finish out of order.
  recentUpdates = Promise.all([recentUpdates, candidate.catch(() => undefined)]).then(async ([, tabId]) => {
    if (!Number.isInteger(tabId)) return;
    recentTabs ??= (await chrome.storage.session.get({ [recentTabsKey]: [] }))[recentTabsKey];
    if (recentTabs[0] === tabId) return;
    const next = [tabId, ...recentTabs.filter((id) => id !== tabId)].slice(0, 200);
    await chrome.storage.session.set({ [recentTabsKey]: next });
    recentTabs = next;
  }).catch(console.warn);
}

function schedulePassivePreview() {
  if (batch || overviewOpening) return;
  clearTimeout(passiveTimer);
  passiveTimer = setTimeout(() => void captureFocusedPreview().catch(() => {}), 55);
}

async function passivePreviewsEnabled() {
  const settings = await chrome.storage.local.get(autoPreviewKey);
  return settings[autoPreviewKey] === passivePreviewSetting;
}

async function captureFocusedPreview() {
  if (batch || overviewOpening || !await passivePreviewsEnabled()) return;
  const win = await chrome.windows.getLastFocused();
  if (!win.focused || win.type !== 'normal') return;
  const [tab] = await chrome.tabs.query({ windowId: win.id, active: true });
  if (tab) await updateVisiblePreview(tab, { passive: true });
}

async function updateVisiblePreview(tab, { passive = false, dispatched } = {}) {
  if (!canPreview(tab) || tab.status !== 'complete') return;
  if (!passive) {
    const key = previewKey(tab.id);
    const cached = (await chrome.storage.session.get(key))[key];
    if (cached?.url === tab.url && Date.now() - cached.at < 1500) return;
  }
  await capturePreview(tab, { passive, dispatched });
}

function overviewBounds(source) {
  const sourceWidth = source.width || 1000;
  const sourceHeight = source.height || 700;
  const width = Math.min(sourceWidth, 1200, Math.max(360, Math.round(sourceWidth * 0.76)));
  const height = Math.min(sourceHeight, 780, Math.max(300, Math.round(sourceHeight * 0.74)));
  const bounds = { width, height };
  if (Number.isFinite(source.left) && Number.isFinite(source.top)) {
    bounds.left = Math.round(source.left + (sourceWidth - width) / 2);
    bounds.top = Math.round(source.top + (sourceHeight - height) / 2);
  }
  return bounds;
}

async function openOverview(tab) {
  if (overviewOpening) return;
  overviewOpening = true;
  clearTimeout(passiveTimer);
  try {
    const [source, views] = await Promise.all([
      chrome.windows.get(tab.windowId),
      chrome.tabs.query({ windowType: 'popup' }),
    ]);
    const bounds = overviewBounds(source);
    if (source.type === 'normal' && !source.incognito) rememberTab(Promise.resolve(tab.id));
    const existing = views.find((view) => view.url?.split('?')[0] === overviewUrl);
    if (existing) {
      const focused = existing.windowId === source.id || await chrome.windows.update(existing.windowId, { ...bounds, focused: true })
        .catch(() => chrome.windows.update(existing.windowId, { focused: true }))
        .catch(() => null);
      if (focused) {
        const windowId = source.type === 'normal' ? source.id : undefined;
        const message = { type: 'overview-source', windowId };
        const ready = await withTimeout(chrome.runtime.sendMessage(message), 1000).catch(() => false);
        if (ready !== true) {
          const url = windowId === undefined ? existing.url : `${overviewUrl}?source=${windowId}`;
          if (url === existing.url) await chrome.tabs.reload(existing.id);
          else await chrome.tabs.update(existing.id, { url });
        }
        return;
      }
    }

    if (!batch) void releaseUnusedWebsiteAccess().catch(console.warn);
    // Give macOS a moment to start capturing the source window before the popup covers it.
    // The popup never waits for Chrome to return the screenshot or for cache writes.
    const dispatch = new Promise((resolve) => {
      void updateVisiblePreview(tab, { dispatched: resolve }).catch(() => {}).finally(resolve);
    });
    await Promise.race([dispatch, pause(25)]);
    const popup = {
      url: `${overviewUrl}?source=${tab.windowId}`,
      type: 'popup', focused: true,
    };
    await chrome.windows.create({ ...popup, ...bounds }).catch((error) => {
      if (bounds.left === undefined) throw error;
      return chrome.windows.create({ ...popup, width: bounds.width, height: bounds.height });
    });
  } finally {
    overviewOpening = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const view = sender.tab;
  if (message?.type !== 'overview-finish-switch' || sender.url?.split('?')[0] !== overviewUrl ||
    !view || !Number.isInteger(message.tabId) || message.tabId === view.id) return;
  void finishOverviewSwitch(view.id, message.tabId).then(respond, () => respond(false));
  return true;
});

async function finishOverviewSwitch(viewId, tabId) {
  const { windowId } = await chrome.tabs.get(tabId);
  // On macOS closing the popup can return focus to the window that opened it.
  const closed = await chrome.tabs.remove(viewId).then(() => true, () => false);
  await chrome.windows.update(windowId, { focused: true });
  return closed;
}

chrome.runtime.onConnect.addListener((port) => {
  const view = port.sender?.tab;
  if (port.name !== 'overview' || !view || port.sender.url?.split('?')[0] !== overviewUrl) return;

  port.onMessage.addListener(({ type }) => {
    if (type === 'start' && batch?.port !== port) {
      const job = { port, cancelled: false };
      if (batch) {
        batch.cancelled = true;
        nextBatch = job;
      } else {
        startBatch(job);
      }
    }
    if (type === 'cancel') {
      if (batch?.port === port) batch.cancelled = true;
      if (nextBatch?.port === port) nextBatch.cancelled = true;
    }
  });
  port.onDisconnect.addListener(() => {
    if (batch?.port === port) batch.cancelled = true;
    if (nextBatch?.port === port) nextBatch.cancelled = true;
  });
});

function startBatch(job) {
  batch = job;
  clearTimeout(grantCleanup);
  clearTimeout(passiveTimer);
  void runBatch(job);
}

function report(job, message) {
  try {
    job.port.postMessage(message);
  } catch {
    job.cancelled = true;
  }
}

async function releaseUnusedWebsiteAccess() {
  if (await passivePreviewsEnabled()) return;
  if (await chrome.permissions.contains(websiteAccess)) {
    await chrome.permissions.remove(websiteAccess);
  }
}

async function runBatch(job) {
  let saved = 0;
  let done = 0;
  let total = 0;
  let error = false;
  try {
    if (!await chrome.permissions.contains(websiteAccess)) throw new Error('Missing website permission');
    const windows = await browserWindows();
    const plans = windows.map((win) => ({
      win,
      targets: win.tabs.filter(canPreview),
    }));
    total = plans.reduce((sum, { targets }) => sum + targets.length, 0);
    report(job, { type: 'progress', done, total });

    for (const { win, targets } of plans) {
      if (job.cancelled) break;
      const original = win.tabs.filter((tab) => tab.highlighted || tab.active);
      let activeId = original.find((tab) => tab.active)?.id;
      let switched = false;

      try {
        for (const tab of targets) {
          if (job.cancelled) break;
          const [active] = await chrome.tabs.query({ windowId: win.id, active: true });
          // Leave a window alone when the user has picked another tab during the scan.
          if (active?.id !== activeId) break;
          try {
            const current = await chrome.tabs.get(tab.id);
            if (current.windowId !== win.id || !canPreview(current)) continue;
            if (activeId !== tab.id) {
              await chrome.tabs.update(tab.id, { active: true });
              activeId = tab.id;
              switched = true;
              await pause(200);
            }
            const ready = await awaitPage(job, win.id, tab.id);
            if (!ready) continue;
            if (await capturePreview(ready, { job })) saved++;
          } catch {
            // Pages can close, navigate, or be protected by Chrome during the scan.
          } finally {
            report(job, { type: 'progress', done: ++done, total });
          }
        }
      } finally {
        if (switched) await restoreSelection(win.id, activeId, original).catch(() => {});
      }
    }
  } catch (cause) {
    console.warn(cause);
    error = true;
  } finally {
    try {
      if (!nextBatch || nextBatch.cancelled) await releaseUnusedWebsiteAccess();
    } catch (cause) {
      console.warn(cause);
      error = true;
    }
    const next = nextBatch;
    nextBatch = undefined;
    batch = undefined;
    report(job, { type: 'finished', saved, total, cancelled: job.cancelled, error });
    if (next && !next.cancelled) startBatch(next);
    else if (next) report(next, { type: 'finished', saved: 0, total: 0, cancelled: true, error: false });
  }
}

async function restoreSelection(windowId, activeId, original) {
  const tabs = await chrome.tabs.query({ windowId });
  if (tabs.find((tab) => tab.active)?.id !== activeId) return;
  const selected = original.sort((a, b) => Number(b.active) - Number(a.active))
    .map((tab) => tabs.find(({ id }) => id === tab.id)?.index)
    .filter(Number.isInteger);
  if (selected.length) await chrome.tabs.highlight({ windowId, tabs: selected });
}

async function awaitPage(job, windowId, tabId) {
  for (let attempt = 0; attempt < 8 && !job.cancelled; attempt++) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || tab.windowId !== windowId || !canPreview(tab)) return null;
    if (tab.status === 'complete') return tab;
    await pause(250);
  }
  return null;
}

function capturePreview(tab, options) {
  const result = captureQueue.then(async () => {
    const screenshot = await captureActiveTab(tab, options);
    return screenshot ? storePreview(tab, screenshot) : false;
  });
  captureQueue = result.catch(() => {});
  return result;
}

async function captureActiveTab(tab, { job, passive, dispatched }) {
  const wait = 520 - (performance.now() - lastCapture);
  if (wait > 0) await pause(wait);
  if (job?.cancelled) return null;
  if (passive && (batch || overviewOpening || !await passivePreviewsEnabled() ||
    !(await chrome.windows.get(tab.windowId)).focused)) return null;
  const [before] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
  if (before?.id !== tab.id || before.url !== tab.url || before.status !== 'complete') return null;
  lastCapture = performance.now();
  const pendingImage = chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 68 });
  dispatched?.();
  let timeout;
  const deadline = new Promise((resolve) => { timeout = setTimeout(() => resolve(null), 1800); });
  const image = await Promise.race([pendingImage, deadline]).finally(() => clearTimeout(timeout));
  if (!image) return null;
  if (passive && (!await passivePreviewsEnabled() || !(await chrome.windows.get(tab.windowId)).focused)) return null;
  const [after] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
  return after?.id === tab.id && after.url === tab.url && after.status === 'complete' ? image : null;
}

async function storePreview(tab, screenshot) {
  const bytes = Uint8Array.from(atob(screenshot.split(',')[1]), (character) => character.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const scale = Math.min(1, 480 / bitmap.width, 300 / bitmap.height);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)),
    Math.max(1, Math.round(bitmap.height * scale)));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.72 });
  const previewBytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (const byte of previewBytes) binary += String.fromCharCode(byte);
  const current = await chrome.tabs.get(tab.id);
  if (current.url !== tab.url || current.status !== 'complete') return false;
  const entry = { url: tab.url, image: `data:${blob.type};base64,${btoa(binary)}`, at: Date.now() };
  const key = previewKey(tab.id);
  try {
    await chrome.storage.session.set({ [key]: entry });
  } catch (error) {
    if (!/quota/i.test(error.message)) throw error;
    const entries = Object.entries(await chrome.storage.session.get(null))
      .filter(([key]) => key.startsWith('preview:')).sort((a, b) => a[1].at - b[1].at);
    await chrome.storage.session.remove(entries.slice(0, Math.ceil(entries.length / 4)).map(([id]) => id));
    await chrome.storage.session.set({ [key]: entry });
  }
  const latest = await chrome.tabs.get(tab.id).catch(() => null);
  if (latest) return true;
  await chrome.storage.session.remove(key);
  return false;
}
