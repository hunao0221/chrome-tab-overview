import { deleteSavedGroup, upsertSavedGroup } from './saved-groups.js';
import { groupColors, projectCollapsedKey, withTimeout } from './shared.js';
import { readInstances } from './project-instances.js';

const projectPrefix = 'project:';

function projectUrl(tab) {
  const url = tab.pendingUrl || tab.url;
  return /^(https?|file):\/\//i.test(url ?? '') ? url : undefined;
}

async function wholeGroup(tabs) {
  const groupId = tabs[0]?.groupId;
  if (!(groupId >= 0) || tabs.some((tab) => tab.groupId !== groupId)) return undefined;
  const group = await withTimeout(chrome.tabGroups.get(groupId), 1500).catch(() => undefined);
  if (!group) return undefined;
  const members = await withTimeout(chrome.tabs.query({ groupId }), 1500);
  const memberIds = new Set(members.map((tab) => tab.id));
  return memberIds.size === tabs.length && tabs.every((tab) => memberIds.has(tab.id))
    ? { id: group.id, title: group.title ?? '', color: group.color, windowId: group.windowId } : undefined;
}

export async function captureProject(selectedIds) {
  const tabs = await withTimeout(chrome.tabs.query({ windowType: 'normal' }), 1500);
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const selected = [...selectedIds].map((id) => byId.get(id)).filter((tab) => tab && !tab.incognito && projectUrl(tab));
  const windows = new Map();
  for (const tab of selected.sort((a, b) => a.index - b.index)) {
    if (!windows.has(tab.windowId)) windows.set(tab.windowId, []);
    windows.get(tab.windowId).push(snapshotTab(tab));
  }
  return { windows: [...windows.values()].map((tabs) => ({ tabs, groups: [] })),
    skipped: selectedIds.size - selected.length, sourceGroup: await wholeGroup(selected) };
}

function snapshotTab(tab) {
  return { url: projectUrl(tab), title: tab.title ?? '', pinned: Boolean(tab.pinned), active: Boolean(tab.active) };
}

export function projectTabCount(project) {
  return project.windows.reduce((count, window) => count + window.tabs.length, 0);
}

function normalize(value) {
  const windows = value.windows.map((window) => ({
    groups: [],
    tabs: window.tabs.map(({ url, title, pinned, active }) => snapshotTab({ url, title, pinned, active })),
  }));
  return { ...value, version: 2, color: Object.hasOwn(groupColors, value.color) ? value.color : null,
    bookmarkId: typeof value.bookmarkId === 'string' ? value.bookmarkId : null, windows };
}

function flatTabs(windows) {
  return windows.flatMap((window) => window.tabs);
}

export async function saveProject(name, color, windows) {
  const key = `${projectPrefix}${crypto.randomUUID()}`;
  const bookmarkId = await upsertSavedGroup({ name, bookmarkId: null }, flatTabs(windows)).catch(() => undefined);
  await chrome.storage.local.set({ [key]: normalize({ version: 2, name, color, createdAt: Date.now(), windows, bookmarkId }) });
  return key;
}

// Joining a group is an explicit "put this into the project" action, so the linked project follows.
export async function syncLinkedProject(groupId) {
  const [key] = Object.entries(await readInstances()).find(([, entry]) => entry.groupId === groupId) ?? [];
  if (!key) return undefined;
  const project = (await listProjects()).find((item) => item.key === key);
  if (!project) return undefined;
  const tabs = await chrome.tabs.query({ groupId });
  return updateProjectFromGroup(project, tabs);
}

export async function listProjects() {
  const values = await chrome.storage.local.get(null);
  return Object.entries(values).filter(([key, value]) => key.startsWith(projectPrefix) && [1, 2].includes(value?.version) &&
    typeof value.name === 'string' && Number.isFinite(value.createdAt) && Array.isArray(value.windows) &&
    value.windows.every((window) => Array.isArray(window?.tabs) && Array.isArray(window.groups)))
    .map(([key, value]) => ({ key, ...normalize(value) })).sort((a, b) => b.createdAt - a.createdAt);
}

async function readProjectForEdit(item) {
  const value = (await chrome.storage.local.get(item.key))[item.key];
  if (!value || (value.updatedAt ?? value.createdAt) !== (item.updatedAt ?? item.createdAt)) {
    throw new Error('Project changed');
  }
  return value;
}

async function writeProject(key, saved, windows, name = saved.name) {
  const updatedAt = Math.max(Date.now(), (saved.updatedAt ?? saved.createdAt) + 1);
  const bookmarkId = await upsertSavedGroup({ name, bookmarkId: saved.bookmarkId }, flatTabs(windows)).catch(() => saved.bookmarkId ?? null);
  const updated = { version: 2, name, color: saved.color ?? null, createdAt: saved.createdAt, updatedAt, bookmarkId, windows };
  await chrome.storage.local.set({ [key]: updated });
  return { key, ...updated };
}

export async function editProject(item, name, retained) {
  const saved = normalize(await readProjectForEdit(item));
  const windows = saved.windows.map((window, index) => ({ groups: [], tabs: window.tabs.filter((_, position) => retained[index]?.has(position)) }))
    .filter((window) => window.tabs.length);
  if (!name || !windows.length) throw new Error('Empty project');
  return writeProject(item.key, saved, windows, name);
}

export async function updateProjectFromGroup(item, tabs) {
  const saved = normalize(await readProjectForEdit(item));
  const snapshot = [...tabs].sort((a, b) => a.index - b.index).filter((tab) => projectUrl(tab)).map(snapshotTab);
  if (!snapshot.length) throw new Error('Empty project');
  return writeProject(item.key, saved, [{ tabs: snapshot, groups: [] }]);
}

export async function deleteProject(item) {
  const saved = await readProjectForEdit(item);
  await chrome.storage.local.remove(item.key);
  await deleteSavedGroup(saved);
}

function projectLayout(windows) {
  const tabs = windows.flatMap((window) => window.tabs);
  const firstActive = tabs.findIndex((tab) => tab.active);
  return tabs.map((tab, index) => ({ ...tab, active: index === firstActive })).sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

function resetProgress(live) {
  live.windowId = undefined;
  live.tabIds.clear();
  live.pinned.clear();
  live.groupId = undefined;
  live.activeSet = false;
}

export async function restoreProject(project, progress, onProgress, targetWindowId) {
  const total = projectTabCount(project);
  const saved = projectLayout(project.windows);
  const collapsed = (await chrome.storage.local.get({ [projectCollapsedKey]: false }))[projectCollapsedKey];
  const intoCurrent = targetWindowId !== undefined;
  const live = progress ??= {};
  live.tabIds ??= new Map();
  live.pinned ??= new Set();
  const target = intoCurrent ? await chrome.windows.get(targetWindowId, { populate: true }).catch(() => undefined) : undefined;
  if (intoCurrent && (!target || target.type !== 'normal' || target.incognito || !Array.isArray(target.tabs))) {
    return { restored: 0, failed: total, layoutFailures: 0, targetUnavailable: true };
  }
  let existing = [];
  if (intoCurrent) {
    live.windowId = targetWindowId;
    const restoredIds = new Set(live.tabIds.values());
    existing = target.tabs.filter((tab) => !restoredIds.has(tab.id));
  } else if (live.windowId !== undefined) {
    const window = await chrome.windows.get(live.windowId).catch(async () =>
      (await chrome.windows.getAll({ windowTypes: ['normal'] })).find(({ id }) => id === live.windowId));
    if (!window) resetProgress(live);
  }
  if (live.groupId !== undefined && !await chrome.tabGroups.get(live.groupId).catch(() => null)) live.groupId = undefined;
  const existingPinned = existing.filter((tab) => tab.pinned).length;
  let restored = 0;
  let layoutFailures = 0;
  let preceding = 0;
  for (const [position, tab] of saved.entries()) {
    try {
      if (!live.tabIds.has(position)) {
        if (!projectUrl(tab)) continue;
        if (live.windowId === undefined) {
          const created = await chrome.windows.create({ url: tab.url, type: 'normal', focused: false });
          if (!Number.isInteger(created?.id)) throw new Error('Restored window was not found');
          live.windowId = created.id;
          const first = created.tabs?.[0] ?? (await chrome.tabs.query({ windowId: live.windowId }))[0];
          if (!Number.isInteger(first?.id)) throw new Error('Restored tab was not found');
          live.tabIds.set(position, first.id);
        } else {
          const created = await chrome.tabs.create({ windowId: live.windowId, url: tab.url,
            active: false, pinned: tab.pinned, index: (tab.pinned ? existingPinned : existing.length) + preceding });
          live.tabIds.set(position, created.id);
          if (created.pinned) live.pinned.add(position);
        }
      }
      if (tab.pinned && !live.pinned.has(position)) {
        await chrome.tabs.update(live.tabIds.get(position), { pinned: true });
        live.pinned.add(position);
      }
    } catch {
      if (live.tabIds.has(position)) layoutFailures++;
    }
    if (live.tabIds.has(position)) {
      restored++;
      preceding++;
    }
    onProgress(restored, total);
  }

  // Group only the unpinned tabs that actually opened, so a retry can add the missing ones to the same group.
  const groupable = saved.flatMap((tab, position) => tab.pinned || !live.tabIds.has(position) ? [] : [live.tabIds.get(position)]);
  if (groupable.length) {
    try {
      if (live.groupId === undefined) {
        live.groupId = await chrome.tabs.group({ tabIds: groupable, createProperties: { windowId: live.windowId } });
      } else {
        const members = new Set((await chrome.tabs.query({ groupId: live.groupId })).map((tab) => tab.id));
        const missing = groupable.filter((id) => !members.has(id));
        if (missing.length) await chrome.tabs.group({ tabIds: missing, groupId: live.groupId });
      }
      await chrome.tabGroups.update(live.groupId, { title: project.name, ...(project.color ? { color: project.color } : {}) });
      if (collapsed) await chrome.tabGroups.update(live.groupId, { collapsed: true });
    } catch {
      layoutFailures++;
    }
  }
  const active = saved.findIndex((tab) => tab.active);
  if (!collapsed && active >= 0 && !live.activeSet) {
    try {
      await chrome.tabs.update(live.tabIds.get(active), { active: true });
      live.activeSet = true;
    } catch {
      layoutFailures++;
    }
  }
  let targetTabId = live.tabIds.get(active >= 0 ? active : 0);
  if (collapsed && live.windowId !== undefined) {
    targetTabId = (await chrome.tabs.query({ windowId: live.windowId, active: true }).catch(() => []))[0]?.id ?? targetTabId;
  }
  return { restored, failed: total - restored, layoutFailures, targetTabId, groupId: live.groupId, windowId: live.windowId };
}
