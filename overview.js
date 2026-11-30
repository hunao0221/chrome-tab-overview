import { autoPreviewKey, browserWindows, canPreview, groupColors, hoverPreviewKey, passivePreviewSetting,
  projectCollapsedKey, recentTabsKey, websiteAccess, withTimeout } from './shared.js';
import { getAllPreviews, getPreview } from './preview-store.js';
import { closedSessionIds, findClosedSession, restoreAccess, restoreClosedTab } from './closed-tabs.js';
import { assignTabGroup, duplicateGroups, moveTabsToWindow, protectedTab } from './tab-organization.js';
import { listProjects, syncLinkedProject } from './projects.js';
import { readInstances, reconcileProjectInstances } from './project-instances.js';
import { setupProjectDialogs } from './project-dialogs.js';
import { restoreArrangement, setupCardInteractions } from './card-interactions.js';

const count = document.querySelector('#count');
const readError = document.querySelector('#read-error');
const retryRead = document.querySelector('#retry-read');
const search = document.querySelector('#search');
const recentButton = document.querySelector('#recent-tab');
const groups = document.querySelector('#groups');
const cardMenu = document.querySelector('#card-menu');
const newWindowDrop = document.querySelector('#new-window-drop');
const bulkActions = document.querySelector('#bulk-actions');
const bulkCount = document.querySelector('#bulk-count');
const bulkDetail = document.querySelector('#bulk-detail');
const clearSelection = document.querySelector('#clear-selection');
const moveSelected = document.querySelector('#move-selected');
const closeSelected = document.querySelector('#close-selected');
const moveDialog = document.querySelector('#move-dialog');
const moveDestination = document.querySelector('#move-destination');
const confirmMove = document.querySelector('#confirm-move');
const groupSelected = document.querySelector('#group-selected');
const saveProject = document.querySelector('#save-project');
const openProjects = document.querySelector('#open-projects');
const groupDialog = document.querySelector('#group-dialog');
const groupDestination = document.querySelector('#group-destination');
const groupWindow = document.querySelector('#group-window');
const groupName = document.querySelector('#group-name');
const groupColor = document.querySelector('#group-color');
const groupSummary = document.querySelector('#group-summary');
const groupCrossing = document.querySelector('#group-crossing');
const groupCrossingList = document.querySelector('#group-crossing-list');
const newGroupFields = document.querySelector('#new-group-fields');
const confirmGroup = document.querySelector('#confirm-group');
const findDuplicates = document.querySelector('#find-duplicates');
const duplicateRecommendation = document.querySelector('#duplicate-recommendation');
const duplicateRecommendationCount = document.querySelector('#duplicate-recommendation-count');
const reviewDuplicates = document.querySelector('#review-duplicates');
const mergeFromOverview = document.querySelector('#merge-from-overview');
const duplicatesTools = document.querySelector('#duplicates-tools');
const leaveDuplicatesButton = document.querySelector('#leave-duplicates');
const selectDuplicates = document.querySelector('#select-duplicates');
const mergeDuplicates = document.querySelector('#merge-duplicates');
const openOverviewButton = document.querySelector('#open-overview');
const empty = document.querySelector('#empty');
const settingsButton = document.querySelector('#open-settings');
const settingsDialog = document.querySelector('#settings');
const overviewNotice = document.querySelector('#overview-notice');
const settingsNotice = document.querySelector('#settings-notice');
const backgroundColor = document.querySelector('#background-color');
const backgroundHelp = document.querySelector('#background-help');
const resetBackground = document.querySelector('#reset-background');
const groupSites = document.querySelector('#group-sites');
const projectCollapsed = document.querySelector('#project-collapsed');
const hoverPreview = document.querySelector('#hover-preview');
const panelPreview = document.querySelector('#panel-preview');
const escapeAction = document.querySelector('#escape-action');
const generate = document.querySelector('#generate');
const auto = document.querySelector('#auto');
const notice = document.querySelector('#notice');
const status = document.querySelector('#status');
const approve = document.querySelector('#approve');
const dismiss = document.querySelector('#dismiss');
const closeToast = document.querySelector('#close-toast');
const closeMessage = document.querySelector('#close-message');
const enableRestore = document.querySelector('#enable-restore');
const undoClose = document.querySelector('#undo-close');
const groupingPreference = 'groupBySite';
const backgroundPreference = 'backgroundTint';
const panelLayoutPreference = 'panelLayout';
const defaultBackgroundColor = backgroundColor.value;
const previousTabUnavailable = '先在 Chrome 里切换一次标签页，再打开页间按回车。';
const tabKey = (id) => `tab:${id}`;
const windowKey = (id) => `window:${id}`;
const siteKey = (windowId, site) => `site:${windowId}:${site}`;
const groupKey = (id) => `group:${id}`;

const previewsByUrl = new Map();
const previewsByOrigin = new Map();
const previewSlots = new Set();
const groupMosaics = new Map();
const navigation = new Map();
const closingTabs = new Set();
const selectedTabs = new Set();
let windows = [];
let nativeGroups = new Map();
const params = new URLSearchParams(location.search);
// The same page also runs as Chrome's side panel, where it is not a tab and must not close itself.
const panelMode = params.has('panel') || !await new Promise((resolve) => chrome.tabs.getCurrent(resolve));
let sourceWindow = Number(params.get('source')) || (panelMode ? (await chrome.windows.getCurrent()).id : 0);
const panelLayoutButton = document.querySelector('#panel-layout');
const panelWindowExpansion = new Map();
const expandedPanelGroups = new Set();
document.body.classList.toggle('panel-mode', panelMode);
document.body.classList.toggle('panel-list', panelMode);
panelLayoutButton.hidden = !panelMode;
openOverviewButton.hidden = !panelMode;
if (!panelMode) document.title = '页间 · 完整总览';
let renderedSourceWindow;
let selectedKey;
let selectionAnchor;
let batchAction;
let duplicatesView;
let openGroup;
let searchScrollTop;
let recentTabs;
let previousTabId;
let groupingEnabled = true;
let pendingTab;
let switchingTab = false;
let refreshTimer;
let refreshRevision = 0;
let readingTabs = false;
let refreshQueued = false;
let hasReadTabs = false;
let phase = 'idle';
let port;
let autoEnabled = false;
let autoPreferenceLoaded = false;
let confirmingAuto = false;
let removalRevision = 0;
let lastRemovedTabId;
let undoEntry;
let undoTimer;
let projectGroupKeys = new Map();
let hoverPreviewEnabled = false;
let hoveredTabControl;
let hoverTimer;

const projects = setupProjectDialogs({
  selection: () => new Set(selectedOpenTabs().map((tab) => tab.id)),
  currentWindowId: () => windows.find((win) => win.id === sourceWindow)?.id,
  windowLabel: (windowId) => {
    const index = windows.findIndex((win) => win.id === windowId);
    return index < 0 ? '其他窗口' : windowLabel(windows[index], index);
  },
  onSaved: (message) => setNotice(message),
  onRestoreState: (busy) => {
    updateControls();
    if (!busy) scheduleRefresh();
  },
  onOpened: (tabId) => void switchTo(tabId),
});

function showPanelPreview() {
  const tab = hoveredTabControl?.isConnected && findTab(Number(hoveredTabControl.dataset.tabId));
  if (!tab) {
    hidePanelPreview();
    return;
  }
  const preview = cachedPreview(tab.url);
  const image = panelPreview.querySelector('img');
  const placeholder = panelPreview.querySelector('.panel-preview-placeholder');
  const windowIndex = windows.findIndex(({ id }) => id === tab.windowId);
  const label = windowIndex >= 0 && windowLabel(windows[windowIndex], windowIndex);
  panelPreview.querySelector('.t').textContent = tab.title || domainFor(tab);
  panelPreview.querySelector('.s').textContent = [label, domainFor(tab), tab.active ? '当前页' : ''].filter(Boolean).join(' · ');
  image.hidden = !preview;
  placeholder.hidden = Boolean(preview);
  if (!preview) {
    image.removeAttribute('src');
  } else if (image.getAttribute('src') !== preview.image) {
    image.src = preview.image;
  }
  panelPreview.hidden = false;
  positionPanelPreview();
}

function hidePanelPreview() {
  clearTimeout(hoverTimer);
  hoveredTabControl = undefined;
  if (!panelPreview.hidden) panelPreview.hidden = true;
}

function positionPanelPreview() {
  if (panelPreview.hidden) return;
  const { top, bottom } = hoveredTabControl.getBoundingClientRect();
  const viewportHeight = document.documentElement.clientHeight;
  if (bottom <= 0 || top >= viewportHeight) {
    hidePanelPreview();
    return;
  }
  const gap = 8;
  const spaceAbove = top - 2 * gap;
  const spaceBelow = viewportHeight - bottom - 2 * gap;
  const maxHeight = Math.min(viewportHeight - 2 * gap, Math.max(100, spaceAbove, spaceBelow));
  panelPreview.style.maxHeight = `${maxHeight}px`;
  const height = panelPreview.offsetHeight;
  const below = spaceBelow >= height || spaceBelow > spaceAbove;
  const y = below ? bottom + gap : top - height - gap;
  panelPreview.style.top = `${Math.max(gap, Math.min(y, viewportHeight - height - gap))}px`;
}

function applyHoverPreviewSetting(enabled) {
  hoverPreviewEnabled = enabled;
  hoverPreview.setAttribute('aria-checked', String(enabled));
  if (!enabled) hidePanelPreview();
}

function applyPanelLayout(layout) {
  if (!panelMode) return;
  const compact = layout !== 'cards';
  if (compact !== document.body.classList.contains('panel-list')) hidePanelPreview();
  document.body.classList.toggle('panel-list', compact);
  const label = compact ? '切换到卡片视图' : '切换到列表视图';
  panelLayoutButton.dataset.icon = compact ? 'cards' : 'list';
  panelLayoutButton.title = label;
  panelLayoutButton.setAttribute('aria-label', label);
}

if (panelMode) {
  groups.addEventListener('pointerover', (event) => {
    if (!hoverPreviewEnabled || event.pointerType === 'touch' || document.body.classList.contains('dragging-active')) return;
    const control = event.target.closest('.tab-open');
    if (!control || control === hoveredTabControl) return;
    hidePanelPreview();
    hoveredTabControl = control;
    hoverTimer = setTimeout(showPanelPreview, 300);
  });
  groups.addEventListener('pointerout', (event) => {
    if (hoveredTabControl?.contains(event.target) && !hoveredTabControl.contains(event.relatedTarget)) hidePanelPreview();
  });
  groups.addEventListener('pointerleave', hidePanelPreview);
  groups.addEventListener('dragstart', hidePanelPreview);
  window.addEventListener('blur', hidePanelPreview);
  window.addEventListener('resize', positionPanelPreview);
  window.addEventListener('scroll', positionPanelPreview, { passive: true });
}

function findTab(tabId) {
  return windows.flatMap((win) => win.tabs).find((tab) => tab.id === tabId);
}

function describeTile(tile) {
  if (!tile || duplicatesView) return undefined;
  if (tile.classList.contains('tab-open')) {
    const tab = findTab(Number(tile.dataset.tabId));
    return tab && { type: 'tab', tab };
  }
  if (tile.classList.contains('native-group')) {
    const group = nativeGroups.get(Number(tile.dataset.itemKey.slice(6)));
    return group && { type: 'group', group };
  }
  const key = tile.dataset.itemKey ?? '';
  if (!tile.classList.contains('site-group') || !key.startsWith('site:')) return undefined;
  const [windowId, site] = key.slice(5).split(/:(.+)/);
  const win = windows.find(({ id }) => id === Number(windowId));
  const tabs = win?.tabs.filter((tab) => groupableSite(tab) === site) ?? [];
  return tabs.length ? { type: 'site', tabs } : undefined;
}

function selectOnly(tabs) {
  selectedTabs.clear();
  for (const tab of tabs) selectedTabs.add(tab.id);
  selectionAnchor = undefined;
  refreshSelection();
}

setupCardInteractions({
  groups, menu: cardMenu, dropZone: newWindowDrop, panelMode, selectedTabs, busy: bulkOperationInProgress,
  describeTile, findTab, nativeGroup: (id) => nativeGroups.get(id), groupTitle: nativeGroupTitle,
  groupTabs: (groupId) => windows.flatMap((win) => win.tabs).filter((tab) => tab.groupId === groupId),
  windowOfSection: (section) => Number(section.dataset.windowId), selectedTabsInOrder: selectedOpenTabs,
  syncProjectForGroup: (groupId) => syncLinkedProject(groupId).then((updated) => { if (updated) projects.refresh(updated); return updated; }),
  selectTabs: selectOnly, openGroupDialog, pushUndo, scheduleRefresh, setNotice, moveTabsToWindow, assignTabGroup,
  closeTabs: (tabs) => closeTabsForUndo({ tabs, protectedCount: 0, duplicateKept: 0 }),
  closeOthers: (tab) => closeTabsForUndo({ tabs: (windows.find(({ id }) => id === tab.windowId)?.tabs ?? [])
    .filter((item) => item.id !== tab.id), protectedCount: 0, duplicateKept: 0 }),
});

function focusSearchIfIdle() {
  const active = document.activeElement;
  if (!settingsDialog.open && !moveDialog.open && !groupDialog.open && !projects.open &&
    (active === document.body || active === document.documentElement)) {
    search.focus({ preventScroll: true });
  }
}

window.addEventListener('focus', () => {
  focusSearchIfIdle();
  scheduleRefresh();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleRefresh();
});

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes[recentTabsKey]) applyRecentTabs(changes[recentTabsKey].newValue ?? []);
  if (!changes.projectInstances) return;
  projectGroupKeys = new Map(Object.entries(changes.projectInstances.newValue ?? {}).map(([key, { groupId }]) => [groupId, key]));
  if (hasReadTabs && phase !== 'scanning' && phase !== 'stopping' && !bulkOperationInProgress()) render();
});

function applyRecentTabs(tabs) {
  recentTabs = tabs;
  if (!windows.length || phase === 'scanning' || phase === 'stopping' || bulkOperationInProgress()) return;
  if (search.value.trim() || duplicatesView) render();
  else updateRecentControl(!openGroup);
}

function connect() {
  const connection = chrome.runtime.connect({ name: 'overview' });
  port = connection;
  connection.onMessage.addListener(({ type, done, total, saved, cancelled, error, skippedDiscarded }) => {
    if (type === 'progress' && phase === 'scanning') {
      setNotice(`正在生成缩略图 ${done} / ${total}…`, 'scanning');
    }
    if (type === 'finished') {
      const skipped = skippedDiscarded ? ` · 跳过 ${skippedDiscarded} 个休眠标签页` : '';
      const message = error ? '生成缩略图时出错，可以再试一次。'
        : cancelled ? `已停止，保存了 ${saved} 张缩略图。`
        : `已生成 ${saved} / ${total} 张网页缩略图。${skipped}`;
      setNotice(message);
      if (pendingTab !== undefined) {
        const tabId = pendingTab;
        pendingTab = undefined;
        void switchTo(tabId);
      } else {
        scheduleRefresh();
      }
    }
  });
  connection.onDisconnect.addListener(() => {
    if (port !== connection) return;
    port = undefined;
    if (phase === 'scanning' || phase === 'stopping') {
      if (!autoEnabled) void chrome.permissions.remove(websiteAccess).catch(console.warn);
      setNotice('截图已中断，可以再试一次。');
      pendingTab = undefined;
      scheduleRefresh();
    }
  });
}

function setNotice(message = '', state = 'idle', fromSettings = false) {
  phase = state;
  const host = fromSettings && settingsDialog.open ? settingsNotice : overviewNotice;
  if (notice.parentElement !== host) host.append(notice);
  status.textContent = message;
  notice.hidden = !message;
  approve.hidden = state !== 'confirm';
  dismiss.hidden = state !== 'confirm' && state !== 'scanning';
  dismiss.textContent = state === 'scanning' ? '停止' : '取消';
  updateControls();
}

function updateControls() {
  const bulkBusy = bulkOperationInProgress();
  auto.disabled = !autoPreferenceLoaded || phase !== 'idle' || bulkBusy;
  auto.setAttribute('aria-checked', String(autoEnabled));
  generate.disabled = phase !== 'idle' || bulkBusy || !windows.some((win) => win.tabs.some(canPreview));
  findDuplicates.disabled = phase !== 'idle' || bulkBusy;
  openProjects.disabled = phase !== 'idle' || bulkBusy;
  projects.syncDestination();
  updateBulkControls();
  if (moveDialog.open) updateMoveButton();
  if (groupDialog.open) updateGroupDialog();
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  if (phase === 'scanning' || phase === 'stopping' || bulkOperationInProgress()) return;
  if (readingTabs) {
    refreshQueued = true;
    return;
  }
  refreshTimer = setTimeout(() => void refresh(), 90);
}

async function refresh() {
  clearTimeout(refreshTimer);
  if (phase === 'scanning' || phase === 'stopping' || bulkOperationInProgress()) return;
  const revision = ++refreshRevision;
  readingTabs = true;
  refreshQueued = false;
  const retryHadFocus = document.activeElement === retryRead;
  retryRead.disabled = true;
  let currentGroups;
  let applied = false;
  void readNativeGroups().then((result) => {
    currentGroups = result;
    if (applied && result && revision === refreshRevision) applyWindows(windows, result);
  }).catch(console.warn);
  try {
    const currentWindows = await readWindows();
    if (revision !== refreshRevision) return;
    hasReadTabs = true;
    applyWindows(currentWindows, currentGroups);
    applied = true;
    readError.hidden = true;
    if (retryHadFocus) focusSearchIfIdle();
  } catch (error) {
    if (revision !== refreshRevision) return;
    console.warn(error);
    if (!hasReadTabs) count.textContent = '读取失败';
    readError.hidden = false;
    retryRead.disabled = false;
    if (retryHadFocus && document.activeElement === document.body) retryRead.focus();
  } finally {
    if (revision === refreshRevision) {
      readingTabs = false;
      if (refreshQueued) scheduleRefresh();
    }
  }
}

retryRead.addEventListener('click', () => void refresh());

async function readWindows() {
  try {
    return await withTimeout(browserWindows(), 1500);
  } catch {
    const tabs = await withTimeout(chrome.tabs.query({ windowType: 'normal' }), 1500);
    const byWindow = new Map();
    for (const tab of tabs) {
      if (tab.incognito) continue;
      if (!byWindow.has(tab.windowId)) byWindow.set(tab.windowId, []);
      byWindow.get(tab.windowId).push(tab);
    }
    return Array.from(byWindow, ([id, tabs]) => ({ id, tabs: tabs.sort((a, b) => a.index - b.index) }));
  }
}

async function readNativeGroups() {
  return chrome.tabGroups?.query({});
}

function applyWindows(currentWindows, currentGroups) {
  if (phase === 'scanning' || phase === 'stopping' || bulkOperationInProgress()) return;
  const next = currentWindows.filter((win) => !win.incognito && win.tabs.length)
    .sort((a, b) => Number(b.id === sourceWindow) - Number(a.id === sourceWindow));
  const groupsChanged = currentGroups && (currentGroups.length !== nativeGroups.size || currentGroups.some((group) => {
    const before = nativeGroups.get(group.id);
    return !before || before.windowId !== group.windowId || before.color !== group.color ||
      before.title !== group.title || before.shared !== group.shared;
  }));
  const unchanged = !groupsChanged && renderedSourceWindow === sourceWindow && next.length === windows.length &&
    next.every((win, index) => {
      const previous = windows[index];
      return win.id === previous.id && win.tabs.length === previous.tabs.length && win.tabs.every((tab, i) => {
        const before = previous.tabs[i];
        return tab.id === before.id && tab.title === before.title && tab.url === before.url && tab.active === before.active &&
          tab.groupId === before.groupId && (!(panelMode || duplicatesView) || tab.pinned === before.pinned) &&
          (!duplicatesView || tab.audible === before.audible);
      });
    });
  windows = next;
  if (currentGroups) nativeGroups = new Map(currentGroups.map((group) => [group.id, group]));
  if (selectedTabs.size) {
    const openIds = new Set(next.flatMap((win) => win.tabs.map(({ id }) => id)));
    for (const id of selectedTabs) if (!openIds.has(id)) selectedTabs.delete(id);
  }
  if (!unchanged) render();
  updateControls();
}

function domainFor(tab) {
  try {
    const url = new URL(tab.url);
    if (url.protocol === 'chrome:') return 'Chrome';
    if (url.protocol === 'file:') return '本地文件';
    if (url.protocol === 'chrome-extension:') return 'Chrome 扩展';
    return url.hostname.replace(/^www\./, '') || url.protocol.slice(0, -1);
  } catch {
    return '网页';
  }
}

function siteFor(tab) {
  return canPreview(tab) ? new URL(tab.url).host.replace(/^www\./, '') : '';
}

function hasNativeGroup(tab) {
  return Number.isInteger(tab.groupId) && tab.groupId >= 0;
}

function groupableSite(tab) {
  return hasNativeGroup(tab) || (panelMode && tab.windowId === sourceWindow && tab.pinned) ? '' : siteFor(tab);
}

function nativeGroupTitle(group) {
  return group?.title?.trim() || '未命名标签组';
}

function element(tag, className, text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function rememberPreview(entry) {
  const preview = { ...entry, blob: entry.image, image: URL.createObjectURL(entry.image) };
  previewsByUrl.set(preview.url, preview);
  const origin = originOf(preview.url);
  const latest = previewsByOrigin.get(origin);
  if (origin && (!latest || latest.at <= preview.at)) previewsByOrigin.set(origin, preview);
  return preview;
}

// Exact matches first; otherwise the newest screenshot of the same site, shown as a stale preview.
function cachedPreview(url) {
  return previewsByUrl.get(url) ?? previewsByOrigin.get(originOf(url));
}

function setImage(slot) {
  const preview = cachedPreview(slot.url);
  slot.element.dataset.stale = String(Boolean(preview && preview.url !== slot.url));
  if (!preview) {
    slot.image.hidden = true;
    slot.image.removeAttribute('src');
  } else if (slot.image.getAttribute('src') !== preview.image) {
    slot.image.src = preview.image;
    slot.image.hidden = false;
  }
}

function applyPreviewUpdate(url) {
  const affected = new Set([url, originOf(url)]);
  return getPreview(url).then((entry) => {
    if (entry) rememberPreview(entry);
    else {
      previewsByUrl.delete(url);
      const origin = originOf(url);
      if (previewsByOrigin.get(origin)?.url === url) {
        previewsByOrigin.delete(origin);
        for (const preview of previewsByUrl.values()) rememberPreview(preview);
      }
    }
    for (const slot of previewSlots) {
      if (affected.has(slot.url) || affected.has(originOf(slot.url))) setImage(slot);
    }
    for (const [mosaic, tabs] of groupMosaics) {
      if (tabs.some((tab) => affected.has(tab.url) || affected.has(originOf(tab.url)))) showMosaicPreviews(mosaic, tabs);
    }
    if (!panelPreview.hidden) showPanelPreview();
  }).catch(() => {});
}

function favicon(tab, size) {
  const image = element('img', 'favicon');
  image.alt = '';
  image.width = image.height = size;
  image.decoding = 'async';
  image.hidden = true;
  image.src = `${chrome.runtime.getURL('_favicon/')}?pageUrl=${encodeURIComponent(tab.url)}&size=${size}`;
  image.addEventListener('load', () => { image.hidden = false; });
  return image;
}

function previewFor(tab, fallback) {
  const domain = domainFor(tab);
  const preview = element('span', 'preview');
  preview.setAttribute('aria-hidden', 'true');
  preview.dataset.color = [...domain].reduce((sum, letter) => sum + letter.codePointAt(0), 0) % 5;
  const image = element('img');
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.hidden = true;
  preview.append(element('span', 'preview-letter', [...fallback][0]?.toUpperCase() || '•'), image);
  const slot = { element: preview, image, url: tab.url };
  setImage(slot);
  return slot;
}

const cardCache = new Map();
let renderStamp = 0;

function addCard(tab, grid, windowLabel, note) {
  const domain = domainFor(tab);
  const title = tab.title || domain;
  const group = hasNativeGroup(tab) ? nativeGroups.get(tab.groupId) : undefined;
  const isCurrent = tab.active && (!panelMode || tab.windowId === sourceWindow);
  const signature = JSON.stringify([title, domain, windowLabel, note, tab.url, isCurrent,
    group && [nativeGroupTitle(group), group.color]]);
  const cached = cardCache.get(`${tab.id}:${Boolean(windowLabel)}`);
  if (cached?.signature === signature) {
    cached.stamp = renderStamp;
    cached.navigation.checkbox.checked = selectedTabs.has(tab.id);
    cached.card.classList.toggle('is-checked', cached.navigation.checkbox.checked);
    cached.navigation.button.classList.remove('is-selected');
    grid.append(cached.card);
    navigation.set(tabKey(tab.id), cached.navigation);
    previewSlots.add(cached.slot);
    setImage(cached.slot);
    return;
  }
  const card = element('div', 'card');
  const button = element('button', 'tile tab-open');
  button.type = 'button';
  button.draggable = true;
  button.dataset.tabId = tab.id;
  button.dataset.itemKey = tabKey(tab.id);
  button.title = title;
  if (panelMode && isCurrent) button.setAttribute('aria-current', 'true');
  const checkbox = element('input', 'tab-select');
  checkbox.type = 'checkbox';
  checkbox.dataset.tabId = tab.id;
  checkbox.dataset.itemKey = tabKey(tab.id);
  checkbox.title = '选择标签页';
  checkbox.setAttribute('aria-label', `选择标签页 ${title}`);
  checkbox.checked = selectedTabs.has(tab.id);
  checkbox.disabled = Boolean(batchAction);
  card.classList.toggle('is-checked', checkbox.checked);
  const closeButton = element('button', 'tab-close', '×');
  closeButton.type = 'button';
  closeButton.hidden = Boolean(duplicatesView);
  closeButton.dataset.tabId = tab.id;
  closeButton.dataset.itemKey = tabKey(tab.id);
  closeButton.title = '关闭此标签页';
  closeButton.setAttribute('aria-label', `关闭标签页 ${title}`);

  const details = element('span', 'details');
  const subtitle = element('span', 'hostname', windowLabel ? `${domain} · ${windowLabel}` : domain);
  if (windowLabel && group) {
    const label = element('span', 'native-group-label', nativeGroupTitle(group));
    label.dataset.groupColor = group.color ?? 'grey';
    subtitle.append(' · ', label);
  }
  if (isCurrent) subtitle.append(element('span', 'marker', ' · 当前标签页'));
  if (windowLabel) subtitle.title = subtitle.textContent;
  const heading = element('span', 'tab-title', title);
  heading.title = title;
  if (canPreview(tab)) heading.prepend(favicon(tab, 16));
  details.append(heading, subtitle);
  if (note) details.append(element('span', 'duplicate-note', note));
  const slot = previewFor(tab, title);
  previewSlots.add(slot);
  button.append(slot.element, details);
  card.append(button, closeButton, checkbox);
  grid.append(card);
  const navigationEntry = { button, closeButton, checkbox };
  navigation.set(tabKey(tab.id), navigationEntry);
  cardCache.set(`${tab.id}:${Boolean(windowLabel)}`, { card, signature, stamp: renderStamp, navigation: navigationEntry, slot });
}

function pruneCardCache() {
  for (const [key, entry] of cardCache) if (entry.stamp !== renderStamp) cardCache.delete(key);
}

function selectedOpenTabs() {
  return windows.flatMap((win) => win.tabs.filter((tab) => selectedTabs.has(tab.id)));
}

function bulkOperationInProgress() {
  return Boolean(batchAction || projects.restoring || (undoEntry?.batch && undoEntry.busy));
}

function closeSelectionPlan(tabs) {
  const closable = tabs.filter((tab) => !protectedTab(tab));
  const protectedCount = tabs.length - closable.length;
  if (!duplicatesView) return { tabs: closable, protectedCount, duplicateKept: 0 };

  const keepers = new Map();
  for (const { url, entries } of duplicateGroups(windows, recentTabs)) {
    const { tab: keeper } = entries.find(({ tab }) => !selectedTabs.has(tab.id) || protectedTab(tab)) ?? entries[0];
    for (const { tab } of entries) if (tab.id !== keeper.id) keepers.set(tab.id, { id: keeper.id, url });
  }
  const targets = closable.filter(({ id }) => keepers.has(id));
  return { tabs: targets, protectedCount, duplicateKept: closable.length - targets.length, keepers };
}

function recommendedDuplicates(groups) {
  const keepers = new Map();
  let groupCount = 0;
  for (const { url, entries } of groups) {
    const [keeper, ...copies] = entries;
    const candidates = copies.filter(({ tab }) => !protectedTab(tab));
    if (candidates.length) groupCount++;
    for (const { tab } of candidates) keepers.set(tab.id, { id: keeper.tab.id, url });
  }
  return { keepers, groupCount };
}

function updateMergeControls(disabled) {
  const atOverview = !duplicatesView && !openGroup && !search.value.trim();
  const groups = duplicatesView?.visible ?? (atOverview ? duplicateGroups(windows, recentTabs) : []);
  const { keepers, groupCount } = recommendedDuplicates(groups);
  const total = keepers.size;
  duplicateRecommendation.hidden = !atOverview || !total;
  if (!duplicateRecommendation.hidden) {
    duplicateRecommendationCount.textContent = `${groupCount} 组重复网页 · 可合并 ${total} 个标签页`;
  }
  reviewDuplicates.disabled = disabled;
  selectDuplicates.disabled = !total || disabled;
  for (const button of [mergeFromOverview, mergeDuplicates]) {
    button.hidden = !total || selectedTabs.size > 0;
    button.disabled = !total || disabled || selectedTabs.size > 0;
    button.textContent = `合并 ${total} 个`;
  }
}

function updateBulkControls() {
  const visible = selectedTabs.size > 0 || Boolean(batchAction);
  const hadFocus = bulkActions.contains(document.activeElement);
  escapeAction.textContent = selectedTabs.size ? '取消选择' : search.value ? '清空搜索'
    : duplicatesView ? '返回总览' : openGroup ? '返回窗口' : '关闭';
  bulkActions.hidden = !visible;
  document.body.toggleAttribute('data-bulk-selection', visible);
  const disabled = bulkOperationInProgress() || closingTabs.size > 0 || Boolean(undoEntry?.busy) || phase !== 'idle';
  updateMergeControls(disabled);
  if (!visible) {
    if (hadFocus) search.focus({ preventScroll: true });
    return;
  }
  const tabs = selectedOpenTabs();
  const plan = closeSelectionPlan(tabs);
  const hidden = tabs.filter((tab) => !navigation.has(tabKey(tab.id))).length;
  const details = [];
  if (plan.protectedCount) details.push(`${plan.protectedCount} 个固定或播放中，关闭时保留`);
  if (plan.duplicateKept) details.push(`${plan.duplicateKept} 个会保留`);
  if (hidden) details.push(`${hidden} 个未出现在当前视图`);
  bulkCount.textContent = { close: '正在关闭标签页…', move: '正在移动标签页…', group: '正在分组…' }[batchAction]
    ?? `已选 ${tabs.length} 个标签页`;
  bulkDetail.hidden = !details.length;
  bulkDetail.textContent = details.join(' · ');
  closeSelected.textContent = `关闭 ${plan.tabs.length} 个`;
  closeSelected.disabled = !plan.tabs.length || disabled;
  moveSelected.disabled = !tabs.length || disabled;
  groupSelected.disabled = !chrome.tabGroups || !tabs.length || disabled;
  saveProject.disabled = !tabs.length || disabled;
  clearSelection.disabled = Boolean(batchAction);
}

function refreshSelection() {
  if (!selectedTabs.size) selectionAnchor = undefined;
  for (const { checkbox } of navigation.values()) {
    if (!checkbox) continue;
    checkbox.checked = selectedTabs.has(Number(checkbox.dataset.tabId));
    checkbox.disabled = Boolean(batchAction);
    checkbox.parentElement.classList.toggle('is-checked', checkbox.checked);
  }
  updateBulkControls();
}

function selectTabs(tabId, extend) {
  if (batchAction) return;
  const ids = extend ? [...navigation.values()].filter(({ checkbox }) => checkbox)
    .map(({ checkbox }) => Number(checkbox.dataset.tabId)) : [];
  const first = ids.indexOf(selectionAnchor);
  if (first >= 0) {
    const last = ids.indexOf(tabId);
    for (const id of ids.slice(Math.min(first, last), Math.max(first, last) + 1)) selectedTabs.add(id);
  } else {
    if (!selectedTabs.delete(tabId)) selectedTabs.add(tabId);
    selectionAnchor = tabId;
  }
  refreshSelection();
}

function showMosaicPreviews(mosaic, tabs) {
  const hasPreview = (tab) => Boolean(cachedPreview(tab.url));
  const representatives = [...tabs].sort((a, b) => Number(b.active) - Number(a.active) ||
    Number(hasPreview(b)) - Number(hasPreview(a)));
  mosaic.replaceChildren(...representatives.slice(0, 2).map((tab) => previewFor(tab, tab.title || domainFor(tab)).element));
}

function addGroupCard(entry, grid) {
  const { key, site, groupId, windowId, tabs } = entry;
  const native = groupId !== undefined;
  const group = nativeGroups.get(groupId);
  const title = native ? nativeGroupTitle(group) : site;
  const isProject = native && projectGroupKeys.has(groupId);
  const containsActive = (!panelMode || windowId === sourceWindow) && tabs.some((tab) => tab.active);
  const button = element('button', native ? 'tile native-group' : 'tile site-group');
  button.type = 'button';
  button.draggable = true;
  button.dataset.itemKey = key;
  if (native) button.dataset.groupColor = group?.color ?? 'grey';
  button.title = isProject ? `${title} · 项目` : title;
  button.setAttribute('aria-label', `查看 ${title} 的 ${tabs.length} 个标签页${isProject ? '，项目标签组' : ''}`);

  const mosaic = element('span', 'site-mosaic');
  mosaic.setAttribute('aria-hidden', 'true');
  groupMosaics.set(mosaic, tabs);
  showMosaicPreviews(mosaic, tabs);

  const details = element('span', 'details');
  const subtitle = element('span', 'hostname', `${tabs.length} 个标签页`);
  if (isProject) subtitle.append(element('span', 'marker', ' · 项目'));
  if (containsActive) subtitle.append(element('span', 'marker', ' · 含当前页'));
  const arrow = element('span', 'site-arrow');
  arrow.setAttribute('aria-hidden', 'true');
  details.append(element('span', 'tab-title', title), subtitle, arrow);
  button.append(mosaic, details);
  navigation.set(key, { button });
  if (panelMode) {
    const expanded = expandedPanelGroups.has(key);
    const container = element('div', 'panel-group');
    const members = element('div', 'grid panel-group-tabs');
    if (native) container.dataset.groupColor = button.dataset.groupColor;
    button.id = `panel-group-toggle-${key}`;
    members.id = `panel-group-tabs-${key}`;
    members.hidden = !expanded;
    members.setAttribute('role', 'group');
    members.setAttribute('aria-labelledby', button.id);
    button.setAttribute('aria-label', `${title}，${tabs.length} 个标签页${isProject ? '，项目标签组' : ''}${containsActive ? '，含当前页' : ''}`);
    button.setAttribute('aria-expanded', String(expanded));
    button.setAttribute('aria-controls', members.id);
    button.classList.toggle('contains-active', containsActive);
    button.addEventListener('click', () => {
      if (expanded) expandedPanelGroups.delete(key);
      else expandedPanelGroups.add(key);
      render();
    });
    if (expanded) for (const tab of tabs) addCard(tab, members);
    container.append(button, members);
    grid.append(container);
  } else {
    button.addEventListener('click', () => {
      openGroup = { key, windowId, site, groupId, scrollTop: window.scrollY };
      render(tabKey(tabs[0].id));
    });
    grid.append(button);
  }
}

function returnToWindow() {
  const { key, scrollTop } = openGroup;
  openGroup = undefined;
  render(key, scrollTop);
}

function addWindowGrid(win, tabs, grouped, grid) {
  const entries = [];
  const byKey = new Map();
  for (const tab of tabs) {
    const site = grouped ? groupableSite(tab) : '';
    const groupId = hasNativeGroup(tab) ? tab.groupId : undefined;
    const key = groupId !== undefined ? groupKey(groupId) : site ? siteKey(win.id, site) : undefined;
    const members = byKey.get(key);
    if (members) {
      members.push(tab);
    } else {
      const entry = { key, site, groupId, tabs: [tab], windowId: win.id };
      entries.push(entry);
      if (key) byKey.set(key, entry.tabs);
    }
  }
  for (const entry of entries) {
    if (entry.groupId !== undefined || entry.tabs.length > 1) addGroupCard(entry, grid);
    else addCard(entry.tabs[0], grid);
  }
}

function locateCurrentTab(win) {
  const tab = win.tabs.find(({ active }) => active);
  if (!tab) return;
  panelWindowExpansion.set(win.id, true);
  if (hasNativeGroup(tab)) {
    expandedPanelGroups.add(groupKey(tab.groupId));
  } else if (groupingEnabled) {
    const site = groupableSite(tab);
    if (site && win.tabs.some((other) => other.id !== tab.id && groupableSite(other) === site)) {
      expandedPanelGroups.add(siteKey(win.id, site));
    }
  }
  render(tabKey(tab.id));
}

function addPanelWindow(win, index, section) {
  const current = win.id === sourceWindow;
  const expanded = panelWindowExpansion.get(win.id) ?? current;
  const header = element('div', 'window-header panel-window-header');
  const title = element('h2');
  const toggle = element('button', 'panel-window-toggle');
  const key = windowKey(win.id);
  const content = element('div', 'panel-window-tabs');
  content.id = `panel-window-tabs-${win.id}`;
  content.hidden = !expanded;
  toggle.type = 'button';
  toggle.dataset.itemKey = key;
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-controls', content.id);
  const chevron = element('span', 'panel-window-chevron');
  chevron.setAttribute('aria-hidden', 'true');
  toggle.append(chevron, element('span', '', windowLabel(win, index)),
    element('span', 'panel-window-count', `${win.tabs.length} 个标签页`));
  toggle.addEventListener('click', () => {
    panelWindowExpansion.set(win.id, !expanded);
    render();
  });
  navigation.set(key, { button: toggle });
  title.append(toggle);
  header.append(title);
  if (current) {
    section.classList.add('panel-current-window');
    const locate = element('button', 'icon-button');
    locate.id = 'locate-current-tab';
    locate.type = 'button';
    locate.dataset.icon = 'locate';
    locate.title = '定位当前页';
    locate.setAttribute('aria-label', locate.title);
    locate.disabled = !win.tabs.some(({ active }) => active);
    const icon = element('span', 'toolbar-icon');
    icon.setAttribute('aria-hidden', 'true');
    locate.append(icon);
    locate.addEventListener('click', () => locateCurrentTab(win));
    header.append(locate);
  }
  section.append(header, content);
  if (!expanded) return;

  const pinned = current ? win.tabs.filter((tab) => tab.pinned) : [];
  if (pinned.length) {
    const pinnedSection = element('section', 'panel-pinned-tabs');
    const pinnedGrid = element('div', 'grid');
    for (const tab of pinned) addCard(tab, pinnedGrid);
    pinnedSection.append(element('h3', '', '已固定'), pinnedGrid);
    content.append(pinnedSection);
  }
  const grid = element('div', 'grid');
  addWindowGrid(win, pinned.length ? win.tabs.filter((tab) => !tab.pinned) : win.tabs, groupingEnabled, grid);
  content.append(grid);
}

function normalizeSearch(text) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

function searchRank(tab, query, terms) {
  const title = normalizeSearch(tab.title ?? '');
  const url = normalizeSearch(tab.url ?? '');
  const group = nativeGroups.get(tab.groupId);
  const groupTitle = group ? normalizeSearch(nativeGroupTitle(group)) : '';
  if (!terms.every((term) => title.includes(term) || url.includes(term) || groupTitle.includes(term))) return -1;
  if (title === query) return 4;
  if (title.startsWith(query)) return 3;
  if (terms.every((term) => title.includes(term))) return 2;
  if (terms.some((term) => title.includes(term))) return 1;
  return 0;
}

function windowLabel(win, index) {
  return win.id === sourceWindow ? '当前窗口' : `窗口 ${index + 1}`;
}

function addSearchResults(fragment, query) {
  const terms = query.split(' ');
  const recentRanks = new Map((recentTabs ?? []).map((id, index) => [id, index]));
  const results = windows.flatMap((win, index) => win.tabs.map((tab) => ({
    tab, label: windowLabel(win, index), rank: searchRank(tab, query, terms),
    recent: recentRanks.get(tab.id) ?? recentRanks.size,
  }))).filter((result) => result.rank >= 0);
  if (!results.length) return 0;
  results.sort((a, b) => b.rank - a.rank || a.recent - b.recent);
  const section = element('section', 'search-results');
  const header = element('div', 'window-header');
  header.append(element('h2', '', '搜索结果'));
  const grid = element('div', 'grid');
  for (const { tab, label } of results) addCard(tab, grid, label);
  section.append(header, grid);
  fragment.append(section);
  return results.length;
}

function addDuplicateResults(fragment, query) {
  const terms = query.split(' ');
  const matches = duplicateGroups(windows, recentTabs).filter(({ entries }) =>
    !query || entries.some(({ tab }) => searchRank(tab, query, terms) >= 0));
  duplicatesView.visible = matches;
  let count = 0;
  for (const { url, entries } of matches) {
    const section = element('section', 'duplicate-group');
    const header = element('div', 'window-header');
    const address = element('h2', '', url);
    address.title = url;
    header.append(address, element('span', '', `${entries.length} 个标签页`));
    const grid = element('div', 'grid');
    entries.forEach(({ tab, win, windowIndex }, index) => {
      const note = tab.pinned ? '已固定 · 保留' : tab.audible ? '播放中 · 保留' : index === 0 ? '建议保留' : '可合并';
      addCard(tab, grid, windowLabel(win, windowIndex), note);
    });
    section.append(header, grid);
    fragment.append(section);
    count += entries.length;
  }
  return count;
}

function showDuplicates() {
  if (findDuplicates.disabled) return;
  if (!duplicatesView) {
    duplicatesView = { search: search.value, searchScrollTop, group: openGroup, scrollTop: window.scrollY,
      selection: [...selectedTabs], anchor: selectionAnchor, visible: [] };
    search.value = '';
    searchScrollTop = undefined;
    openGroup = undefined;
    selectedTabs.clear();
    selectionAnchor = undefined;
    selectedKey = undefined;
    setNotice();
    render(undefined, 0);
  }
  if (settingsDialog.open) settingsDialog.close();
  else leaveDuplicatesButton.focus({ preventScroll: true });
}

function leaveDuplicates() {
  const saved = duplicatesView;
  duplicatesView = undefined;
  const openIds = new Set(windows.flatMap((win) => win.tabs.map(({ id }) => id)));
  selectedTabs.clear();
  for (const id of saved.selection) if (openIds.has(id)) selectedTabs.add(id);
  selectionAnchor = saved.anchor;
  selectedKey = undefined;
  search.value = saved.search;
  searchScrollTop = saved.searchScrollTop;
  openGroup = saved.group;
  render(undefined, saved.scrollTop);
  search.focus({ preventScroll: true });
}

function updateRecentControl(show) {
  let previous;
  if (show && recentTabs?.length) {
    const current = windows.find((win) => win.id === sourceWindow)?.tabs.find((tab) => tab.active);
    if (current) {
      const tabs = new Map(windows.flatMap((win) => win.tabs.map((tab) => [tab.id, tab])));
      const id = recentTabs.find((id) => id !== current.id && tabs.has(id) && !closingTabs.has(id));
      previous = tabs.get(id);
    }
  }
  previousTabId = previous?.id;
  if ((previous || !show) && status.textContent === previousTabUnavailable) setNotice();
  const recentHadFocus = document.activeElement === recentButton;
  recentButton.hidden = !show;
  recentButton.disabled = !previous;
  if (previous) {
    const description = `切回「${previous.title || domainFor(previous)}」`;
    recentButton.title = `回车${description}`;
    recentButton.setAttribute('aria-label', description);
    search.setAttribute('aria-description', `空搜索时按回车${description}`);
  } else {
    recentButton.title = '先在 Chrome 里切换一次标签页';
    recentButton.setAttribute('aria-label', '上个标签');
    if (show) search.setAttribute('aria-description', recentButton.title);
    else search.removeAttribute('aria-description');
    if (recentHadFocus) search.focus({ preventScroll: true });
  }
}

function render(focusKey, scrollTop = panelMode ? window.scrollY : undefined) {
  if (!hasReadTabs) return;
  renderStamp++;
  const focused = document.activeElement;
  const focusedKey = focused?.dataset.itemKey;
  const focusedIndex = navigation.has(focusedKey) ? [...navigation.keys()].indexOf(focusedKey) : -1;
  const focusedBack = focused?.classList.contains('site-back');
  const query = normalizeSearch(search.value);
  const fragment = document.createDocumentFragment();
  const total = windows.reduce((sum, win) => sum + win.tabs.length, 0);
  const isNative = openGroup?.groupId !== undefined;
  const groupWindowId = isNative ? nativeGroups.get(openGroup.groupId)?.windowId ?? openGroup.windowId : openGroup?.windowId;
  const groupTabs = openGroup && windows.find((win) => win.id === groupWindowId)?.tabs.filter((tab) =>
    isNative ? tab.groupId === openGroup.groupId : !hasNativeGroup(tab) && siteFor(tab) === openGroup.site);
  if (openGroup && !(groupTabs?.length >= (isNative ? 1 : 2))) {
    const hadSiteFocus = focusedBack || focused?.closest('.site-panel');
    if (hadSiteFocus && groupTabs?.length) focusKey ??= tabKey(groupTabs[0].id);
    openGroup = undefined;
  }
  const showingGroup = !query && openGroup;
  let backButton;
  previewSlots.clear();
  groupMosaics.clear();
  navigation.clear();

  const matchedCount = duplicatesView ? addDuplicateResults(fragment, query) : query ? addSearchResults(fragment, query) : total;
  for (const [index, win] of (duplicatesView || query ? [] : windows).entries()) {
    const section = element('section', 'window');
    section.dataset.windowId = win.id;
    fragment.append(section);
    if (panelMode) {
      addPanelWindow(win, index, section);
      continue;
    }
    const header = element('div', 'window-header');
    header.append(element('h2', '', windowLabel(win, index)), element('span', '', `${win.tabs.length} 个标签页`));
    const grid = element('div', 'grid');
    section.append(header);
    if (showingGroup && win.id === groupWindowId) {
      const panel = element('div', 'site-panel');
      const siteHeader = element('div', 'site-header');
      backButton = element('button', 'site-back', '← 返回窗口');
      backButton.type = 'button';
      backButton.addEventListener('click', returnToWindow);
      const native = nativeGroups.get(showingGroup.groupId);
      const title = isNative ? nativeGroupTitle(native) : showingGroup.site;
      const heading = element('h3', isNative ? 'native-group-title' : '', title);
      if (isNative) heading.dataset.groupColor = native?.color ?? 'grey';
      siteHeader.append(backButton, heading, element('span', '', `${groupTabs.length} 个标签页`));
      for (const tab of groupTabs) addCard(tab, grid);
      panel.append(siteHeader, grid);
      section.append(panel);
    } else {
      addWindowGrid(win, win.tabs, groupingEnabled, grid);
      section.append(grid);
    }
  }

  groups.replaceChildren(fragment);
  pruneCardCache();
  document.body.toggleAttribute('data-large', total > 60);
  duplicatesTools.hidden = !duplicatesView;
  renderedSourceWindow = sourceWindow;
  updateBulkControls();
  count.textContent = duplicatesView ? `${duplicatesView.visible.length} 组重复网页`
    : query ? `${matchedCount} / ${total} 个标签页` : `${total} 个标签页 · ${windows.length} 个窗口`;
  count.hidden = !duplicatesView && !query && windows.length === 1;
  empty.hidden = matchedCount > 0;
  empty.textContent = query ? '没有匹配的标签页。' : duplicatesView ? '没有找到网址完全相同的网页。' : '没有打开的标签页。';
  updateRecentControl(!duplicatesView && !query && !showingGroup);
  if (!navigation.has(selectedKey)) selectedKey = undefined;
  navigation.get(selectedKey)?.button.classList.add('is-selected');
  const focusedItem = navigation.get(focusedKey);
  if (scrollTop !== undefined) window.scrollTo({ top: scrollTop });
  if (navigation.has(focusKey)) {
    select(focusKey);
  } else if (focused?.id === 'locate-current-tab') {
    document.getElementById(focused.id)?.focus({ preventScroll: true });
  } else if (focusedBack && backButton) {
    backButton.focus({ preventScroll: true });
  } else if (focusedItem) {
    const control = focused.classList.contains('tab-select') ? focusedItem.checkbox
      : focused.classList.contains('tab-close') ? focusedItem.closeButton : focusedItem.button;
    control.focus({ preventScroll: true });
  } else if (focusedIndex >= 0 || focusedBack) {
    const nextItem = [...navigation.values()][Math.min(focusedIndex, navigation.size - 1)];
    (nextItem?.button ?? search).focus({ preventScroll: true });
  }
  if (!panelPreview.hidden) showPanelPreview();
}

function select(key) {
  navigation.get(selectedKey)?.button.classList.remove('is-selected');
  selectedKey = key;
  const button = navigation.get(key)?.button;
  button?.classList.add('is-selected');
  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: 'nearest' });
}

async function switchTo(tabId) {
  if (tabId === undefined || switchingTab || bulkOperationInProgress()) return;
  if (phase === 'scanning' || phase === 'stopping') {
    pendingTab = tabId;
    stopScan();
    return;
  }
  switchingTab = true;
  try {
    await chrome.tabs.update(tabId, { active: true });
    if (panelMode) {
      const { windowId } = await chrome.tabs.get(tabId);
      await chrome.windows.update(windowId, { focused: true });
      return;
    }
    const finished = await chrome.runtime.sendMessage({ type: 'overview-finish-switch', tabId }).catch(() => false);
    if (finished || window.closed) return;

    const { windowId } = await chrome.tabs.get(tabId);
    await chrome.windows.update(windowId, { focused: true });
    window.close();
  } catch (error) {
    console.warn('无法切换标签页', error);
    setNotice('暂时无法切换到这个标签页，请重试。');
    scheduleRefresh();
  } finally {
    switchingTab = false;
  }
}

async function removeTabForUndo(tabId, protect = false, keeper) {
  const revision = removalRevision;
  const before = await closedSessionIds().catch(() => null);
  const sibling = keeper && await chrome.tabs.get(keeper.id).catch(() => null);
  const tab = await chrome.tabs.get(tabId);
  if (protect && protectedTab(tab)) return { kept: 'protected' };
  if (keeper && (tab.url !== keeper.url || sibling?.url !== keeper.url ||
    (tab.pendingUrl && tab.pendingUrl !== keeper.url) || (sibling.pendingUrl && sibling.pendingUrl !== keeper.url))) {
    return { kept: 'duplicate' };
  }
  await chrome.tabs.remove(tabId);
  const onlyThisTabClosed = () => removalRevision === revision + 1 && lastRemovedTabId === tabId;
  const session = before && onlyThisTabClosed()
    ? await findClosedSession(tab, before).then((id) => onlyThisTabClosed() ? id : undefined).catch(() => undefined)
    : undefined;
  return { tab, session, canEnable: !before };
}

async function closeTab(tabId) {
  if (batchAction || undoEntry?.busy || closingTabs.has(tabId)) return;
  closingTabs.add(tabId);
  updateBulkControls();
  try {
    const record = await removeTabForUndo(tabId);
    const { tab } = record;
    const title = tab.title || domainFor(tab);
    undoEntry = { records: [record], canEnable: record.canEnable, message: `已关闭「${title}」`, restoredCount: 0 };
    updateCloseToast();
    scheduleCloseToast();
  } catch {
    if (navigation.has(tabKey(tabId))) setNotice('无法关闭这个标签页，请重试。', phase);
    scheduleRefresh();
  } finally {
    closingTabs.delete(tabId);
    updateBulkControls();
  }
}

async function closeSelectedTabs() {
  if (closeSelected.disabled) return;
  await closeTabsForUndo(closeSelectionPlan(selectedOpenTabs()));
}

async function mergeRecommendedTabs() {
  const button = duplicatesView ? mergeDuplicates : mergeFromOverview;
  if (button.disabled) return;
  const groups = duplicatesView?.visible ?? duplicateGroups(windows, recentTabs);
  const { keepers } = recommendedDuplicates(groups);
  const tabs = windows.flatMap((win) => win.tabs.filter(({ id }) => keepers.has(id)));
  if (!tabs.length) return;
  await closeTabsForUndo({ tabs, keepers, protectedCount: 0, duplicateKept: 0 }, true);
  const nextFocus = duplicatesView ? leaveDuplicatesButton : duplicateRecommendation.hidden ? search : reviewDuplicates;
  nextFocus.focus({ preventScroll: true });
}

async function closeTabsForUndo(plan, merging = false) {
  batchAction = 'close';
  updateControls();
  refreshSelection();
  updateCloseToast();
  const records = [];
  let kept = plan.protectedCount;
  let duplicateKept = plan.duplicateKept;
  let failed = 0;
  for (const { id } of plan.tabs.reverse()) {
    try {
      const record = await removeTabForUndo(id, true, plan.keepers?.get(id));
      if (record.kept === 'protected') kept++;
      else if (record.kept === 'duplicate') duplicateKept++;
      else records.push(record);
    } catch {
      failed++;
    }
  }
  batchAction = undefined;
  selectedTabs.clear();
  render();
  refreshSelection();
  updateControls();
  const details = [kept ? `保留 ${kept} 个固定或播放中的标签页` : '',
    duplicateKept ? `跳过 ${duplicateKept} 个仅剩或网址已变化的标签页` : '', failed ? `${failed} 个未能关闭` : ''].filter(Boolean);
  const message = [merging ? `已合并 ${records.length} 个重复标签页` : `已关闭 ${records.length} 个标签页`, ...details].join(' · ');
  if (records.length) {
    undoEntry = { records: records.reverse(), canEnable: records.some(({ canEnable }) => canEnable), batch: true,
      replacementWindows: new Map(), message, restoredCount: 0 };
    scheduleCloseToast();
  } else setNotice(message);
  updateCloseToast();
  scheduleRefresh();
}

function moveTargets() {
  const destination = moveDestination.value === 'new' ? undefined : Number(moveDestination.value);
  return { destination, tabs: selectedOpenTabs().filter((tab) => tab.windowId !== destination) };
}

function updateMoveButton() {
  const { destination, tabs } = moveTargets();
  const available = destination === undefined || windows.some(({ id }) => id === destination);
  const total = tabs.length;
  confirmMove.textContent = available ? `移动 ${total} 个标签页` : '目标窗口已关闭';
  confirmMove.disabled = !total || !available;
}

function openMoveDialog() {
  if (moveSelected.disabled) return;
  const tabs = selectedOpenTabs();
  const options = windows.flatMap((win, index) => {
    if (!tabs.some((tab) => tab.windowId !== win.id)) return [];
    const active = win.tabs.find((tab) => tab.active)?.title;
    const label = [windowLabel(win, index), `${win.tabs.length} 个标签页`, active].filter(Boolean).join(' · ');
    return [new Option(label, win.id)];
  });
  moveDestination.replaceChildren(...options, new Option('新窗口', 'new'));
  updateMoveButton();
  moveDialog.showModal();
}

async function moveSelectedTabs(event) {
  event.preventDefault();
  const { tabs, destination } = moveTargets();
  if (confirmMove.disabled || moveSelected.disabled) return;
  batchAction = 'move';
  moveDialog.close();
  refreshSelection();
  updateControls();
  updateCloseToast();
  const snapshot = await Promise.all(tabs.map((tab) => chrome.tabs.get(tab.id).catch(() => null)));
  const { moved, failed, pinFailures } = await moveTabsToWindow(tabs, destination);
  const result = [`已移动 ${moved.length} 个标签页`];
  if (failed.length) result.push(`${failed.length} 个未能移动`);
  if (pinFailures) result.push(`${pinFailures} 个的固定状态未能保留`);
  await finishTabArrangement(failed, moveSelected, result.join(' · '), () =>
    restoreArrangement(snapshot.filter((tab) => tab && moved.includes(tab.id))));
}

function groupingPlan() {
  const creating = groupDestination.value === 'new';
  const group = creating ? undefined : nativeGroups.get(Number(groupDestination.value));
  const windowId = creating ? Number(groupWindow.value) : group?.windowId;
  const selected = selectedOpenTabs();
  const tabs = selected.filter((tab) => !tab.pinned && (creating || tab.groupId !== group?.id));
  return { creating, group, windowId, tabs, pinned: selected.filter((tab) => tab.pinned).length,
    available: (creating || Boolean(group)) && windows.some((win) => win.id === windowId) };
}

function updateGroupDialog() {
  const { creating, group, windowId, tabs, pinned, available } = groupingPlan();
  newGroupFields.hidden = !creating;
  groupColor.dataset.groupColor = groupColor.value;
  confirmGroup.textContent = creating ? '创建标签组' : '加入标签组';
  confirmGroup.disabled = !available || !tabs.length;
  const crossing = available ? tabs.filter((tab) => tab.windowId !== windowId) : [];
  groupCrossing.hidden = !crossing.length;
  groupCrossingList.replaceChildren(...crossing.map((tab) => element('li', '', tab.title || domainFor(tab))));
  if (!available) {
    groupSummary.textContent = '目标标签组或窗口已关闭。';
    return;
  }
  const summary = [tabs.length ? `${tabs.length} 个标签页将加入` : '所选标签页已在组内或已固定'];
  if (crossing.length) summary.push(`${crossing.length} 个会从其他窗口移入`);
  if (pinned) summary.push(`${pinned} 个固定标签页保留原位`);
  if (group?.shared) summary.push('组内成员可看到加入的标签页');
  groupSummary.textContent = summary.join(' · ');
}

function openGroupDialog() {
  if (groupSelected.disabled) return;
  const destinations = [new Option('新建标签组', 'new')];
  const windowOptions = windows.map((win, index) => {
    const label = windowLabel(win, index);
    for (const group of nativeGroups.values()) {
      if (group.windowId !== win.id) continue;
      const shared = group.shared ? ' · 共享' : '';
      destinations.push(new Option(`${nativeGroupTitle(group)} · ${label}${shared}`, group.id));
    }
    return new Option(label, win.id);
  });
  groupDestination.replaceChildren(...destinations);
  groupWindow.replaceChildren(...windowOptions);
  groupWindow.value = String(selectedOpenTabs().find((tab) => !tab.pinned)?.windowId ?? windows[0]?.id);
  groupName.value = '';
  groupCrossing.open = false;
  groupColor.replaceChildren(...Object.entries(groupColors).map(([color, label]) => new Option(label, color)));
  updateGroupDialog();
  groupDialog.showModal();
}

async function groupSelectedTabs(event) {
  event.preventDefault();
  const { group, windowId, tabs, pinned: alreadyPinned, available } = groupingPlan();
  if (!available || !tabs.length || groupSelected.disabled) return;
  const target = { windowId, groupId: group?.id, shared: group?.shared, title: groupName.value.trim(), color: groupColor.value };
  batchAction = 'group';
  groupDialog.close();
  refreshSelection();
  updateControls();
  updateCloseToast();
  const snapshot = await Promise.all(tabs.map((tab) => chrome.tabs.get(tab.id).catch(() => null)));
  const { joined, failed, pinned, appearanceFailed, destinationChanged } = await assignTabGroup(tabs, target);
  const synced = joined && group ? await syncLinkedProject(group.id).catch(() => undefined) : undefined;
  if (synced) projects.refresh(synced);
  const result = [destinationChanged ? '目标标签组已变化，请重新选择' : `已将 ${joined} 个标签页加入标签组`];
  if (synced) result.push(`已更新项目「${synced.name}」`);
  if (alreadyPinned + pinned) result.push(`${alreadyPinned + pinned} 个固定标签页保留原位`);
  if (failed.length) result.push(`${failed.length} 个未能加入`);
  if (appearanceFailed) result.push('组名或颜色未能更新');
  await finishTabArrangement(failed, groupSelected, result.join(' · '), () =>
    restoreArrangement(snapshot.filter(Boolean)));
}

async function finishTabArrangement(failed, retryButton, message, restore) {
  selectedTabs.clear();
  for (const id of failed) selectedTabs.add(id);
  selectionAnchor = undefined;
  batchAction = undefined;
  await refresh();
  refreshSelection();
  if (restore && !failed.length) pushUndo(message, restore);
  else {
    updateCloseToast();
    setNotice(message);
  }
  (retryButton.disabled || !failed.length ? search : retryButton).focus({ preventScroll: true });
}

function pushUndo(message, restore) {
  undoEntry = { records: [], canEnable: false, batch: true, message, restored: false, restoredCount: 0, restore };
  updateCloseToast();
  scheduleCloseToast();
}

function updateCloseToast() {
  closeToast.hidden = !undoEntry;
  closeToast.toggleAttribute('data-batch', Boolean(undoEntry?.batch) && !undoEntry?.restore);
  if (!undoEntry) return;
  closeMessage.textContent = undoEntry.message;
  closeMessage.title = undoEntry.message;
  undoClose.textContent = undoEntry.batch && !undoEntry.restore ? '撤销整批' : '撤销';
  undoClose.hidden = Boolean(undoEntry.restored);
  enableRestore.hidden = !undoEntry.canEnable || Boolean(undoEntry.restored);
  undoClose.disabled = Boolean(batchAction || undoEntry.busy);
  enableRestore.disabled = Boolean(batchAction || undoEntry.busy);
  updateControls();
}

function scheduleCloseToast() {
  clearTimeout(undoTimer);
  if (!undoEntry) return;
  undoTimer = setTimeout(() => {
    if (undoEntry.busy || closeToast.matches(':hover') || closeToast.contains(document.activeElement)) return;
    undoEntry = undefined;
    updateCloseToast();
  }, undoEntry.batch ? 15000 : 8000);
}

closeToast.addEventListener('pointerleave', scheduleCloseToast);
closeToast.addEventListener('focusout', scheduleCloseToast);
enableRestore.addEventListener('click', async () => {
  const entry = undoEntry;
  if (!entry || entry.busy || batchAction) return;
  entry.busy = true;
  updateCloseToast();
  try {
    const granted = await chrome.permissions.request(restoreAccess);
    if (granted) {
      entry.canEnable = false;
      entry.message = '已启用完整恢复。下次关闭时可恢复浏览记录。';
    }
  } catch {
    entry.message = '无法启用完整恢复，仍可重新打开网页。';
  } finally {
    entry.busy = false;
    if (undoEntry === entry) {
      updateCloseToast();
      scheduleCloseToast();
    }
  }
});

undoClose.addEventListener('click', async () => {
  const entry = undoEntry;
  if (!entry || entry.busy || entry.restored || batchAction || closingTabs.size) return;
  entry.busy = true;
  updateCloseToast();
  if (entry.restore) {
    try {
      entry.message = await entry.restore() ?? '已撤销';
      entry.restored = true;
    } catch {
      entry.message = '无法撤销，请重试。';
    } finally {
      entry.busy = false;
      if (undoEntry === entry) {
        updateCloseToast();
        scheduleCloseToast();
      }
      scheduleRefresh();
    }
    return;
  }
  const remaining = [];
  try {
    for (const record of entry.records) {
      try {
        const method = await restoreClosedTab(record.tab, record.session, entry.replacementWindows);
        entry.restoredCount++;
        if (!entry.batch) {
          const title = record.tab.title || domainFor(record.tab);
          entry.message = method === 'session' ? `已恢复「${title}」` : `已重新打开「${title}」`;
        }
      } catch {
        remaining.push(record);
      }
    }
    entry.records = remaining;
    entry.restored = !remaining.length;
    if (entry.batch) {
      entry.message = `已恢复 ${entry.restoredCount} 个标签页` + (remaining.length ? ` · ${remaining.length} 个可重试` : '');
    } else if (remaining.length) entry.message = '无法恢复这个标签页，请重试。';
  } finally {
    entry.busy = false;
    if (undoEntry === entry) {
      updateCloseToast();
      scheduleCloseToast();
    }
    scheduleRefresh();
  }
});

function stopScan() {
  if (phase !== 'scanning') return;
  setNotice('正在停止并恢复原来的标签页…', 'stopping');
  port?.postMessage({ type: 'cancel' });
}

function moveSelection(key) {
  const keys = [...navigation.keys()];
  const focused = document.activeElement?.dataset.itemKey;
  const currentKey = navigation.has(focused) ? focused : selectedKey;
  const current = navigation.get(currentKey);
  if (!current) {
    select(keys[0]);
    return;
  }
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const offset = key === 'ArrowLeft' ? -1 : 1;
    const next = keys[keys.indexOf(currentKey) + offset];
    if (next !== undefined) select(next);
    return;
  }
  const origin = current.button.getBoundingClientRect();
  const direction = key === 'ArrowUp' ? -1 : 1;
  let nearest;
  for (const [itemKey, item] of navigation) {
    const rect = item.button.getBoundingClientRect();
    const row = (rect.top - origin.top) * direction;
    const column = Math.abs(rect.left - origin.left);
    if (row < 2) continue;
    if (!nearest || row < nearest.row || (row === nearest.row && column < nearest.column)) {
      nearest = { itemKey, row, column };
    }
  }
  if (nearest) select(nearest.itemKey);
}

function startBatch() {
  if (!port) connect();
  if (settingsDialog.open) settingsDialog.close();
  setNotice('正在准备截图…', 'scanning');
  port.postMessage({ type: 'start' });
}

function confirmAccess(automatic) {
  confirmingAuto = automatic;
  approve.textContent = automatic ? '授权并开启' : autoEnabled ? '开始批量生成' : '授权并生成';
  const message = automatic
    ? '正常浏览时会为当前网页留下缩略图，存于本次 Chrome 会话。Chrome 会提示可读取和更改所有网站数据，关闭自动模式时会撤销权限。'
    : autoEnabled ? '批量生成会短暂切换各窗口里的标签页以截图，结束后会恢复。休眠中的标签页会跳过。'
      : '批量生成会短暂切换各窗口里的标签页，休眠中的标签页会跳过。Chrome 会提示可读取和更改所有网站数据，结束后会撤销权限。';
  setNotice(message, 'confirm', true);
  approve.focus();
}

generate.addEventListener('click', () => confirmAccess(false));
auto.addEventListener('click', async () => {
  if (!autoEnabled) {
    confirmAccess(true);
    return;
  }
  setNotice('正在关闭自动缩略图…', 'disabling', true);
  try {
    await chrome.storage.local.remove(autoPreviewKey);
    autoEnabled = false;
    await chrome.permissions.remove(websiteAccess);
    setNotice('自动缩略图已关闭，网站访问权限已撤销。', 'idle', true);
  } catch {
    setNotice('关闭自动缩略图时出错，可以在 Chrome 的扩展程序详情里检查网站访问权限。', 'idle', true);
  }
});
approve.addEventListener('click', async () => {
  const automatic = confirmingAuto;
  if (!automatic && autoEnabled) {
    startBatch();
    return;
  }
  setNotice('等待 Chrome 授权…', 'requesting', true);
  try {
    if (!await chrome.permissions.request(websiteAccess)) {
      setNotice('已取消授权。', 'idle', true);
      return;
    }
    if (automatic) {
      await chrome.storage.local.set({ [autoPreviewKey]: passivePreviewSetting });
      autoEnabled = true;
      setNotice('自动缩略图已开启。你浏览过的网页会陆续出现预览。', 'idle', true);
    } else {
      startBatch();
    }
  } catch {
    if (!autoEnabled) await chrome.permissions.remove(websiteAccess).catch(console.warn);
    setNotice('无法启动截图，可以再试一次。', 'idle', true);
  }
});
dismiss.addEventListener('click', () => {
  if (phase === 'scanning') stopScan();
  else {
    setNotice();
    (confirmingAuto ? auto : generate).focus();
  }
});
openOverviewButton.addEventListener('click', async () => {
  openOverviewButton.disabled = true;
  const opened = await chrome.runtime.sendMessage({ type: 'open-overview', windowId: sourceWindow }).catch(() => false);
  openOverviewButton.disabled = false;
  if (!opened) setNotice('暂时无法打开完整总览，请重试。');
});
settingsButton.addEventListener('click', () => {
  hidePanelPreview();
  settingsDialog.showModal();
  settingsButton.setAttribute('aria-expanded', 'true');
});
openProjects.addEventListener('click', () => void projects.openList());
document.querySelector('#close-settings').addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('click', (event) => {
  if (event.target === settingsDialog) settingsDialog.close();
});
settingsDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  dismissSettings();
});
settingsDialog.addEventListener('close', () => {
  if (settingsDialog.open) return;
  settingsButton.setAttribute('aria-expanded', 'false');
  if (notice.parentElement === settingsNotice) {
    if (phase === 'confirm' || phase === 'idle') setNotice();
    else overviewNotice.append(notice);
  }
  if (!projects.open) (duplicatesView ? leaveDuplicatesButton : settingsButton).focus({ preventScroll: true });
});

function dismissSettings() {
  if (phase === 'confirm') dismiss.click();
  else settingsDialog.close();
}

function applyBackgroundTint(value) {
  const tint = /^#[\da-f]{6}$/i.test(value ?? '') ? value : '';
  const root = document.documentElement;
  root.toggleAttribute('data-custom-background', Boolean(tint));
  if (tint) root.style.setProperty('--background-tint', tint);
  else root.style.removeProperty('--background-tint');
  if (backgroundColor.value !== (tint || defaultBackgroundColor)) backgroundColor.value = tint || defaultBackgroundColor;
  resetBackground.disabled = !tint;
  backgroundHelp.textContent = tint ? '当前使用自定义色调。' : '跟随 Chrome 深浅模式，使用默认配色。';
}

backgroundColor.addEventListener('input', () => applyBackgroundTint(backgroundColor.value));
backgroundColor.addEventListener('change', () => {
  applyBackgroundTint(backgroundColor.value);
  void chrome.storage.local.set({ [backgroundPreference]: backgroundColor.value })
    .catch(() => setNotice('无法保存背景色。', phase, true));
});
resetBackground.addEventListener('click', () => {
  applyBackgroundTint();
  backgroundColor.focus();
  void chrome.storage.local.remove(backgroundPreference)
    .catch(() => setNotice('无法恢复默认背景色。', phase, true));
});

groupSites.addEventListener('click', () => {
  groupingEnabled = !groupingEnabled;
  if (openGroup?.site) openGroup = undefined;
  groupSites.setAttribute('aria-checked', String(groupingEnabled));
  render();
  void chrome.storage.local.set({ [groupingPreference]: groupingEnabled })
    .catch(() => setNotice('无法保存分组偏好。', phase, true));
});

projectCollapsed.addEventListener('click', () => {
  const enabled = projectCollapsed.getAttribute('aria-checked') !== 'true';
  projectCollapsed.setAttribute('aria-checked', String(enabled));
  void chrome.storage.local.set({ [projectCollapsedKey]: enabled })
    .catch(() => setNotice('无法保存项目偏好。', phase, true));
});

hoverPreview.addEventListener('click', async () => {
  hoverPreview.disabled = true;
  try {
    await chrome.storage.local.set({ [hoverPreviewKey]: !hoverPreviewEnabled });
  } catch {
    setNotice('无法保存悬停缩略图偏好。', phase, true);
  } finally {
    hoverPreview.disabled = false;
  }
});
panelLayoutButton.addEventListener('click', async () => {
  panelLayoutButton.disabled = true;
  const layout = document.body.classList.contains('panel-list') ? 'cards' : 'list';
  try {
    await chrome.storage.local.set({ [panelLayoutPreference]: layout });
  } catch {
    setNotice('无法保存侧边栏视图。');
  } finally {
    panelLayoutButton.disabled = false;
  }
});
chrome.storage.local.onChanged.addListener((changes) => {
  if (changes[hoverPreviewKey]) applyHoverPreviewSetting(changes[hoverPreviewKey].newValue !== false);
  if (changes[panelLayoutPreference]) applyPanelLayout(changes[panelLayoutPreference].newValue);
});

function updateSearch() {
  selectedKey = undefined;
  const searching = Boolean(search.value.trim());
  if (searching) searchScrollTop ??= window.scrollY;
  const scrollTop = searching ? 0 : searchScrollTop;
  if (!searching) searchScrollTop = undefined;
  render(undefined, scrollTop);
}

search.addEventListener('input', updateSearch);
recentButton.addEventListener('click', () => void switchTo(previousTabId));
findDuplicates.addEventListener('click', showDuplicates);
reviewDuplicates.addEventListener('click', showDuplicates);
mergeFromOverview.addEventListener('click', () => void mergeRecommendedTabs());
mergeDuplicates.addEventListener('click', () => void mergeRecommendedTabs());
leaveDuplicatesButton.addEventListener('click', leaveDuplicates);
selectDuplicates.addEventListener('click', () => {
  if (selectDuplicates.disabled) return;
  for (const { entries } of duplicatesView.visible) {
    entries.forEach(({ tab }, index) => {
      if (index && !protectedTab(tab)) selectedTabs.add(tab.id);
      else selectedTabs.delete(tab.id);
    });
  }
  selectionAnchor = undefined;
  refreshSelection();
});
clearSelection.addEventListener('click', () => {
  selectedTabs.clear();
  refreshSelection();
});
moveSelected.addEventListener('click', openMoveDialog);
moveDestination.addEventListener('change', updateMoveButton);
document.querySelector('#cancel-move').addEventListener('click', () => moveDialog.close());
document.querySelector('#move-form').addEventListener('submit', (event) => void moveSelectedTabs(event));
groupSelected.addEventListener('click', openGroupDialog);
for (const control of [groupDestination, groupWindow, groupColor]) control.addEventListener('change', updateGroupDialog);
document.querySelector('#cancel-group').addEventListener('click', () => groupDialog.close());
document.querySelector('#group-form').addEventListener('submit', (event) => void groupSelectedTabs(event));
closeSelected.addEventListener('click', () => void closeSelectedTabs());
groups.addEventListener('click', (event) => {
  const control = event.target.closest('[data-tab-id]');
  if (!control) return;
  const tabId = Number(control.dataset.tabId);
  if (control.classList.contains('tab-close')) void closeTab(tabId);
  else if (control.classList.contains('tab-select') || event.metaKey || event.ctrlKey || event.shiftKey || selectedTabs.size) {
    selectTabs(tabId, event.shiftKey);
  } else void switchTo(tabId);
});
document.addEventListener('keydown', (event) => {
  if (moveDialog.open || groupDialog.open || projects.open || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (event.repeat) return;
    if (settingsDialog.open) dismissSettings();
    else if (bulkOperationInProgress()) return;
    else if (phase === 'confirm') dismiss.click();
    else if (selectedTabs.size) clearSelection.click();
    else if (search.value) {
      search.value = '';
      search.focus({ preventScroll: true });
      updateSearch();
    } else if (duplicatesView) leaveDuplicates();
    else if (openGroup) returnToWindow();
    else if (!panelMode) window.close();
    return;
  }
  if (settingsDialog.open) return;
  const inSearch = event.target === search;
  const onPage = event.target === document.body || event.target === document.documentElement;
  if (event.key === 'Enter' && (inSearch || onPage)) {
    event.preventDefault();
    if (event.repeat) return;
    if (!recentButton.hidden) {
      if (previousTabId !== undefined) void switchTo(previousTabId);
      else if (phase === 'idle' && renderedSourceWindow !== undefined) setNotice(previousTabUnavailable);
      return;
    }
    const item = navigation.values().next().value;
    item?.button.click();
    return;
  }
  const allowedArrow = inSearch ? /^Arrow(Down|Up)$/ : /^Arrow(Left|Right|Down|Up)$/;
  if ((inSearch || onPage || event.target.closest('[data-item-key]')) && allowedArrow.test(event.key)) {
    event.preventDefault();
    moveSelection(event.key);
  }
});

for (const event of [chrome.tabs.onCreated, chrome.tabs.onMoved,
  chrome.tabs.onAttached, chrome.tabs.onDetached, chrome.tabs.onReplaced, chrome.tabs.onActivated,
  chrome.tabGroups?.onCreated, chrome.tabGroups?.onUpdated, chrome.tabGroups?.onMoved, chrome.tabGroups?.onRemoved]) {
  event?.addListener(scheduleRefresh);
}
chrome.tabs.onRemoved.addListener((tabId, { windowId }) => {
  removalRevision++;
  lastRemovedTabId = tabId;
  selectedTabs.delete(tabId);
  const win = windows.find(({ id }) => id === windowId);
  if (win) {
    win.tabs = win.tabs.filter(({ id }) => id !== tabId);
    if (!win.tabs.length) windows = windows.filter(({ id }) => id !== windowId);
    if (!bulkOperationInProgress()) {
      render();
      updateControls();
    }
  }
  scheduleRefresh();
});
chrome.tabs.onUpdated.addListener((_id, change) => {
  if (change.title !== undefined || change.url !== undefined || change.groupId !== undefined ||
    change.pinned !== undefined || change.audible !== undefined) scheduleRefresh();
});

let previewUpdates = new Set();
let previewsLoading = true;
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'preview-updated' || typeof message.url !== 'string') return;
  if (previewsLoading) previewUpdates.add(message.url);
  else void applyPreviewUpdate(message.url);
});

async function loadPreviewCache() {
  for (const entry of await getAllPreviews().catch(() => [])) rememberPreview(entry);
  previewsLoading = false;
  for (const url of previewUpdates) void applyPreviewUpdate(url);
  previewUpdates = new Set();
  for (const [mosaic, tabs] of groupMosaics) showMosaicPreviews(mosaic, tabs);
  for (const slot of previewSlots) setImage(slot);
  if (!panelPreview.hidden) showPanelPreview();
}

async function loadProjectInstances() {
  await reconcileProjectInstances(await listProjects());
  projectGroupKeys = new Map(Object.entries(await readInstances()).map(([key, { groupId }]) => [groupId, key]));
  if (hasReadTabs) render();
}

async function loadSettings() {
  const defaults = {
    [autoPreviewKey]: null, [groupingPreference]: true, [backgroundPreference]: null,
    [projectCollapsedKey]: false, [hoverPreviewKey]: true, [panelLayoutPreference]: 'list',
  };
  const settings = await chrome.storage.local.get(defaults);
  const groupingChanged = groupingEnabled !== settings[groupingPreference];
  groupingEnabled = settings[groupingPreference];
  groupSites.setAttribute('aria-checked', String(groupingEnabled));
  groupSites.disabled = false;
  projectCollapsed.setAttribute('aria-checked', String(settings[projectCollapsedKey] === true));
  applyHoverPreviewSetting(settings[hoverPreviewKey] !== false);
  hoverPreview.disabled = false;
  applyPanelLayout(settings[panelLayoutPreference]);
  panelLayoutButton.disabled = !panelMode;
  applyBackgroundTint(settings[backgroundPreference]);
  backgroundColor.disabled = false;
  if (groupingChanged) render();
  autoEnabled = settings[autoPreviewKey] === passivePreviewSetting && await chrome.permissions.contains(websiteAccess);
  autoPreferenceLoaded = true;
  updateControls();
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.type !== 'overview-source' || panelMode) return;
  if (!settingsDialog.open && !moveDialog.open && !groupDialog.open && !projects.open) search.focus({ preventScroll: true });
  if (Number.isInteger(message.windowId) && message.windowId !== sourceWindow) {
    sourceWindow = message.windowId;
    const url = new URL(location.href);
    url.searchParams.set('source', sourceWindow);
    history.replaceState(null, '', url);
  }
  scheduleRefresh();
  respond(true);
});

void loadSettings().catch(console.warn);
void loadProjectInstances().catch(console.warn);
void chrome.storage.session.get({ [recentTabsKey]: [] }).then((session) => {
  if (recentTabs === undefined) applyRecentTabs(session[recentTabsKey]);
}).catch(console.warn);
void refresh().then(() => {
  focusSearchIfIdle();
  requestAnimationFrame(() => requestAnimationFrame(() => void loadPreviewCache().catch(console.warn)));
});
