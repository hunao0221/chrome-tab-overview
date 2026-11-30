import { autoPreviewKey, browserWindows, canPreview, overviewUrl, passivePreviewSetting, quickUrl,
  recentTabsKey, websiteAccess, withTimeout } from './shared.js';
import { getPreview, putPreview } from './preview-store.js';
import { handleGroupRemoved } from './project-instances.js';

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

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.commands.onCommand.addListener((command) => {
  if (command === 'open-quick-switch') void openQuickSwitch().catch(console.warn);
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
// Current Chrome passes the TabGroup itself to onRemoved; older docs describe (removeInfo, group).
// Window moves are not reported reliably, so liveProjectGroup refreshes windowId from tabGroups.get instead.
chrome.tabGroups.onRemoved.addListener((first, second) =>
  void handleGroupRemoved(first?.groupId ?? first?.id ?? second?.groupId).catch(console.warn));
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if ((change.status === 'complete' || change.url) && tab.status === 'complete' && tab.active && canPreview(tab)) {
    schedulePassivePreview();
  }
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
  const cached = await getPreview(tab.url).catch(() => undefined);
  // Passive captures only refresh a page whose screenshot is old; explicit captures may repeat within 1.5 s.
  if (cached && Date.now() - cached.at < (passive ? 5 * 60 * 1000 : 1500)) return;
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

function viewBounds(source, width, height) {
  const sourceWidth = source.width || width;
  const sourceHeight = source.height || height;
  const bounds = { width: Math.min(width, sourceWidth), height: Math.min(height, sourceHeight) };
  if (Number.isFinite(source.left) && Number.isFinite(source.top)) {
    bounds.left = Math.round(source.left + (sourceWidth - bounds.width) / 2);
    bounds.top = Math.round(source.top + (sourceHeight - bounds.height) / 2);
  }
  return bounds;
}

async function createView(url, bounds) {
  await chrome.windows.create({ url, type: 'popup', focused: true, ...bounds }).catch((error) => {
    if (bounds.left === undefined) throw error;
    return chrome.windows.create({ url, type: 'popup', focused: true, width: bounds.width, height: bounds.height });
  });
}

async function focusView(existing, source, bounds) {
  return existing.windowId === source.id || await chrome.windows.update(existing.windowId, { ...bounds, focused: true })
    .catch(() => chrome.windows.update(existing.windowId, { focused: true }))
    .catch(() => null);
}

async function openQuickSwitch() {
  const source = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  if (!source || source.type !== 'normal' || source.incognito) return;
  const url = `${quickUrl}?source=${source.id}`;
  const bounds = viewBounds(source, 940, 560);
  const views = await chrome.tabs.query({ windowType: 'popup' });
  const existing = views.find((view) => view.url?.split('?')[0] === quickUrl);
  if (existing) {
    if (await focusView(existing, source, bounds) && existing.url !== url) await chrome.tabs.update(existing.id, { url }).catch(() => {});
    return;
  }
  await createView(url, bounds);
}

async function openOverview(windowId) {
  if (overviewOpening) return;
  overviewOpening = true;
  clearTimeout(passiveTimer);
  try {
    const [source, views, activeTabs] = await Promise.all([
      chrome.windows.get(windowId), chrome.tabs.query({ windowType: 'popup' }), chrome.tabs.query({ windowId, active: true })]);
    const bounds = overviewBounds(source);
    const tab = activeTabs[0];
    if (source.type === 'normal' && !source.incognito && tab) rememberTab(Promise.resolve(tab.id));
    const url = `${overviewUrl}?source=${windowId}`;
    const existing = views.find((view) => view.url?.split('?')[0] === overviewUrl && !new URL(view.url).searchParams.has('panel'));
    if (existing) {
      if (await focusView(existing, source, bounds)) {
        const ready = await withTimeout(chrome.runtime.sendMessage({ type: 'overview-source', windowId }), 1000).catch(() => false);
        if (ready !== true) {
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
      if (tab) void updateVisiblePreview(tab, { dispatched: resolve }).catch(() => {}).finally(resolve);
      else resolve();
    });
    await Promise.race([dispatch, pause(25)]);
    await createView(url, bounds);
  } finally {
    overviewOpening = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const page = sender.url?.split('?')[0];
  if (message?.type === 'open-overview' && (page === quickUrl || page === overviewUrl) && Number.isInteger(message.windowId)) {
    void openOverview(message.windowId).then(() => respond(true), () => respond(false));
    return true;
  }
  const view = sender.tab;
  if (message?.type !== 'overview-finish-switch' || page !== overviewUrl ||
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
  // The overview page runs both as a popup tab and as the side panel, which has no tab.
  if (port.name !== 'overview' || port.sender?.id !== chrome.runtime.id || port.sender.url?.split('?')[0] !== overviewUrl) return;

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
  let skippedDiscarded = 0;
  let error = false;
  try {
    if (!await chrome.permissions.contains(websiteAccess)) throw new Error('Missing website permission');
    const windows = await browserWindows();
    const plans = windows.map((win) => {
      const candidates = win.tabs.filter(canPreview);
      const targets = candidates.filter((tab) => !tab.discarded);
      skippedDiscarded += candidates.length - targets.length;
      return { win, targets };
    });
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
    report(job, { type: 'finished', saved, total, cancelled: job.cancelled, error, skippedDiscarded });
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
  const scale = Math.min(1, 960 / bitmap.width, 600 / bitmap.height);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)),
    Math.max(1, Math.round(bitmap.height * scale)));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.7 });
  await putPreview({ url: tab.url, image: blob, at: Date.now() });
  chrome.runtime.sendMessage({ type: 'preview-updated', url: tab.url }).catch(() => {});
  return true;
}
