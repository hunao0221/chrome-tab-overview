import { hoverPreviewKey, quickUrl, recentTabsKey } from './shared.js';
import { getPreview } from './preview-store.js';

const sourceWindow = Number(new URLSearchParams(location.search).get('source'));
const input = document.querySelector('#quick-search');
const list = document.querySelector('#quick-list');
const empty = document.querySelector('#quick-empty');
const count = document.querySelector('#quick-count');
const previewPane = document.querySelector('#quick-preview');
const previewImage = previewPane.querySelector('img');
const previewPlaceholder = previewPane.querySelector('.quick-preview-placeholder');
const previewTitle = previewPane.querySelector('.t');
const previewMeta = previewPane.querySelector('.s');
const objectUrls = new Map();
let previewTab;
let hoverTimer;
let hoverPreviewEnabled = false;
let tabs = [];
let rows = [];
let selected = 0;
let switching = false;

const normalize = (text) => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

function domainFor(tab) {
  try {
    return new URL(tab.url).hostname.replace(/^www\./, '') || tab.url;
  } catch {
    return tab.url;
  }
}

async function load() {
  const [windows, groups, session] = await Promise.all([
    chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
    chrome.tabGroups.query({}),
    chrome.storage.session.get({ [recentTabsKey]: [] }),
  ]);
  const recent = new Map((session[recentTabsKey] ?? []).map((id, index) => [id, index]));
  const byId = new Map(groups.map((group) => [group.id, group]));
  const order = new Map(windows.map((win, index) => [win.id, index]));
  tabs = windows.flatMap((win) => win.tabs.filter((tab) => !tab.incognito).map((tab) => ({
    id: tab.id, title: tab.title || tab.url, url: tab.url, active: tab.active, windowId: win.id,
    source: win.id === sourceWindow, label: win.id === sourceWindow ? '当前窗口' : `窗口 ${order.get(win.id) + 1}`,
    group: tab.groupId >= 0 ? byId.get(tab.groupId) : undefined,
  }))).sort((a, b) => (recent.get(a.id) ?? recent.size) - (recent.get(b.id) ?? recent.size));
  render();
}

function matches(tab, query) {
  return [tab.title, tab.url, tab.group?.title ?? ''].some((text) => normalize(text ?? '').includes(query));
}

function render() {
  const query = normalize(input.value);
  const shown = tabs.filter((tab) => !query || matches(tab, query));
  list.replaceChildren();
  rows = shown.map((tab, index) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'option');
    button.dataset.tabId = tab.id;
    button.title = tab.url;
    if (/^https?:\/\//.test(tab.url)) {
      const icon = document.createElement('img');
      icon.alt = '';
      icon.width = icon.height = 16;
      icon.src = `${chrome.runtime.getURL('_favicon/')}?pageUrl=${encodeURIComponent(tab.url)}&size=16`;
      button.append(icon);
    }
    const text = document.createElement('span');
    text.className = 'quick-text';
    text.append(Object.assign(document.createElement('span'), { className: 'quick-title', textContent: tab.title }));
    const meta = [tab.label, domainFor(tab)];
    if (tab.group) meta.unshift(tab.group.title || '未命名标签组');
    if (tab.active) meta.push('当前页');
    const detail = document.createElement('span');
    detail.className = 'quick-meta';
    detail.textContent = meta.join(' · ');
    if (tab.group) detail.dataset.groupColor = tab.group.color ?? 'grey';
    text.append(detail);
    button.append(text);
    button.addEventListener('click', () => void switchTo(tab));
    item.append(button);
    list.append(item);
    return { tab, button };
  });
  selected = 0;
  empty.hidden = rows.length > 0;
  empty.textContent = query ? '没有匹配的标签页。' : '没有打开的标签页。';
  count.textContent = query ? `${rows.length} / ${tabs.length}` : `${tabs.length} 个标签页`;
  highlight(false);
}

function highlight(scroll = true) {
  clearTimeout(hoverTimer);
  rows.forEach(({ button }, index) => {
    button.classList.toggle('is-selected', index === selected);
    button.setAttribute('aria-selected', String(index === selected));
  });
  if (scroll) rows[selected]?.button.scrollIntoView({ block: 'nearest' });
  void showPreview(rows[selected]?.tab);
}

// The pane follows the hovered row, or the keyboard selection while typing.
async function showPreview(tab) {
  previewTab = tab;
  if (!tab) {
    previewImage.hidden = true;
    previewPlaceholder.hidden = false;
    previewPlaceholder.textContent = '';
    previewTitle.textContent = previewMeta.textContent = '';
    return;
  }
  const entry = await getPreview(tab.url).catch(() => undefined);
  if (previewTab !== tab) return;
  previewTitle.textContent = tab.title;
  previewMeta.textContent = [tab.label, domainFor(tab), tab.active ? '当前页' : ''].filter(Boolean).join(' · ');
  if (!entry) {
    previewImage.hidden = true;
    previewImage.removeAttribute('src');
    previewPlaceholder.hidden = false;
    previewPlaceholder.textContent = '暂无截图';
    return;
  }
  if (!objectUrls.has(tab.url)) {
    for (const url of objectUrls) URL.revokeObjectURL(url[1]);
    objectUrls.clear();
    objectUrls.set(tab.url, URL.createObjectURL(entry.image));
  }
  previewImage.src = objectUrls.get(tab.url);
  previewImage.hidden = false;
  previewPlaceholder.hidden = true;
}

list.addEventListener('pointerover', (event) => {
  if (!hoverPreviewEnabled || event.pointerType === 'touch') return;
  const button = event.target.closest('button[data-tab-id]');
  if (!button || button.contains(event.relatedTarget)) return;
  const row = rows.find((item) => item.button === button);
  if (!row || row.tab === previewTab) return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => void showPreview(row.tab), 300);
});
list.addEventListener('pointerout', (event) => {
  const button = event.target.closest('button[data-tab-id]');
  if (button && !button.contains(event.relatedTarget)) clearTimeout(hoverTimer);
});
list.addEventListener('pointerleave', () => {
  clearTimeout(hoverTimer);
  if (previewTab !== rows[selected]?.tab) void showPreview(rows[selected]?.tab);
});

chrome.storage.local.onChanged.addListener((changes) => {
  if (!changes[hoverPreviewKey]) return;
  hoverPreviewEnabled = changes[hoverPreviewKey].newValue !== false;
  if (hoverPreviewEnabled) return;
  clearTimeout(hoverTimer);
  if (previewTab !== rows[selected]?.tab) void showPreview(rows[selected]?.tab);
});

async function switchTo(tab) {
  if (switching) return;
  switching = true;
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    window.close();
  } catch {
    switching = false;
    void load();
  }
}

function move(delta) {
  if (!rows.length) return;
  selected = (selected + delta + rows.length) % rows.length;
  highlight();
}

input.addEventListener('input', render);
input.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'ArrowDown') { event.preventDefault(); move(1); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); move(-1); }
  else if (event.key === 'Enter' && !event.repeat) { event.preventDefault(); if (rows[selected]) void switchTo(rows[selected].tab); }
  else if (event.key === 'Escape') { event.preventDefault(); if (input.value) { input.value = ''; render(); } else window.close(); }
});
document.querySelector('#quick-overview').addEventListener('click', () => {
  if (!Number.isInteger(sourceWindow)) return;
  void chrome.runtime.sendMessage({ type: 'open-overview', windowId: sourceWindow }).catch(() => false).then(() => window.close());
});
for (const event of [chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onUpdated, chrome.tabs.onMoved,
  chrome.tabs.onActivated, chrome.tabs.onAttached, chrome.tabs.onDetached, chrome.tabGroups.onUpdated]) {
  event.addListener(() => void load().catch(console.warn));
}
window.addEventListener('focus', () => void load().catch(console.warn));

void chrome.storage.local.get({ [hoverPreviewKey]: true }).then((settings) => {
  hoverPreviewEnabled = settings[hoverPreviewKey] !== false;
}).catch(console.warn);
void load().catch(console.warn);
