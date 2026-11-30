import { withTimeout } from './shared.js';

const projectPrefix = 'project:';

function projectUrl(tab) {
  const url = tab.pendingUrl || tab.url;
  return /^(https?|file):\/\//i.test(url ?? '') ? url : undefined;
}

export async function captureProject(selectedIds) {
  const tabs = await withTimeout(chrome.tabs.query({ windowType: 'normal' }), 1500);
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const selected = [...selectedIds].map((id) => byId.get(id)).filter((tab) => tab && !tab.incognito && projectUrl(tab));
  const groups = new Map();
  if (selected.some((tab) => tab.groupId >= 0)) {
    const nativeGroups = await withTimeout(chrome.tabGroups.query({}), 1500);
    for (const group of nativeGroups) groups.set(group.id, group);
  }

  const windows = new Map();
  for (const tab of selected) {
    if (!windows.has(tab.windowId)) windows.set(tab.windowId, { tabs: [], groups: [], groupIds: new Map() });
  }
  for (const tab of selected.sort((a, b) => a.index - b.index)) {
    const window = windows.get(tab.windowId);
    if (tab.groupId >= 0 && !window.groupIds.has(tab.groupId)) {
      const group = groups.get(tab.groupId);
      if (!group || group.windowId !== tab.windowId) throw new Error('A selected Chrome tab group changed during capture');
      window.groupIds.set(tab.groupId, window.groups.length);
      window.groups.push({ title: group.title ?? '', color: group.color });
    }
    window.tabs.push({ url: projectUrl(tab), title: tab.title ?? '', pinned: Boolean(tab.pinned),
      active: Boolean(tab.active), group: window.groupIds.get(tab.groupId) ?? null });
  }
  return { windows: [...windows.values()].map(({ tabs, groups }) => ({ tabs, groups })),
    skipped: selectedIds.size - selected.length };
}

export function projectTabCount(project) {
  return project.windows.reduce((count, window) => count + window.tabs.length, 0);
}

export async function saveProject(name, windows) {
  const key = `${projectPrefix}${crypto.randomUUID()}`;
  await chrome.storage.local.set({ [key]: { version: 1, name, createdAt: Date.now(), windows } });
  return key;
}

export async function listProjects() {
  const values = await chrome.storage.local.get(null);
  return Object.entries(values).filter(([key, value]) => key.startsWith(projectPrefix) && value?.version === 1 &&
    typeof value.name === 'string' && Number.isFinite(value.createdAt) && Array.isArray(value.windows) &&
    value.windows.every((window) => Array.isArray(window?.tabs) && Array.isArray(window.groups)))
    .map(([key, value]) => ({ key, ...value })).sort((a, b) => b.createdAt - a.createdAt);
}

async function readProjectForEdit(item) {
  const value = (await chrome.storage.local.get(item.key))[item.key];
  if (!value || (value.updatedAt ?? value.createdAt) !== (item.updatedAt ?? item.createdAt)) {
    throw new Error('Project changed');
  }
  return value;
}

export async function editProject(item, name, retained) {
  const saved = await readProjectForEdit(item);
  const windows = saved.windows.flatMap((window, index) => {
    const tabs = window.tabs.filter((_, position) => retained[index]?.has(position));
    if (!tabs.length) return [];
    const usedGroups = new Set(tabs.map((tab) => tab.group));
    const groupPositions = new Map();
    const groups = window.groups.filter((_, position) => {
      if (!usedGroups.has(position)) return false;
      groupPositions.set(position, groupPositions.size);
      return true;
    });
    return [{ tabs: tabs.map((tab) => ({ ...tab, group: groupPositions.get(tab.group) ?? null })), groups }];
  });
  if (!name || !windows.length) throw new Error('Empty project');
  const updatedAt = Math.max(Date.now(), (saved.updatedAt ?? saved.createdAt) + 1);
  const updated = { ...saved, name, windows, updatedAt };
  await chrome.storage.local.set({ [item.key]: updated });
  return { key: item.key, ...updated };
}

export async function deleteProject(item) {
  await readProjectForEdit(item);
  await chrome.storage.local.remove(item.key);
}

function mergeProjectWindows(windows) {
  const groups = [];
  const tabs = [];
  let activeSaved = false;
  for (const window of windows) {
    for (const tab of window.tabs) {
      const active = tab.active && !activeSaved;
      activeSaved ||= active;
      tabs.push({ ...tab, active, group: tab.group === null ? null : groups.length + tab.group });
    }
    groups.push(...window.groups);
  }
  tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
  return { tabs, groups };
}

export async function restoreProject(project, progress, onProgress, targetWindowId) {
  const total = projectTabCount(project);
  const intoCurrent = targetWindowId !== undefined;
  const layouts = intoCurrent ? [mergeProjectWindows(project.windows)] : project.windows;
  const target = intoCurrent ? await chrome.windows.get(targetWindowId, { populate: true }).catch(() => undefined) : undefined;
  if (intoCurrent && (!target || target.type !== 'normal' || target.incognito || !Array.isArray(target.tabs))) {
    return { restored: 0, failed: total, layoutFailures: 0, targetUnavailable: true };
  }
  let restored = 0;
  let layoutFailures = 0;
  let openedWindows = 0;
  let targetTabId;
  for (const [index, saved] of layouts.entries()) {
    const live = progress[index] ??= { tabIds: new Map(), groups: new Map(), pinned: new Set() };
    let existing = [];
    if (intoCurrent) {
      live.windowId = targetWindowId;
      const restoredIds = new Set(live.tabIds.values());
      existing = target.tabs.filter((tab) => !restoredIds.has(tab.id));
    } else if (live.windowId !== undefined) {
      const window = await chrome.windows.get(live.windowId).catch(async () =>
        (await chrome.windows.getAll({ windowTypes: ['normal'] })).find(({ id }) => id === live.windowId));
      if (!window) {
        live.windowId = undefined;
        live.tabIds.clear();
        live.groups.clear();
        live.pinned.clear();
        live.activeSet = false;
      }
    }
    const existingPinned = existing.filter((tab) => tab.pinned).length;
    let preceding = 0;
    for (const [position, tab] of saved.tabs.entries()) {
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

    if (live.windowId !== undefined) openedWindows++;
    // Group after all tabs in this window are present, so a retry can insert missing tabs in their saved order.
    if (live.tabIds.size !== saved.tabs.length) continue;
    for (const [groupIndex, group] of saved.groups.entries()) {
      const state = live.groups.get(groupIndex) ?? {};
      live.groups.set(groupIndex, state);
      if (state.ready) continue;
      const tabIds = saved.tabs.flatMap((tab, position) => tab.group === groupIndex ? [live.tabIds.get(position)] : []);
      try {
        state.id ??= await chrome.tabs.group({ tabIds, createProperties: { windowId: live.windowId } });
        await chrome.tabGroups.update(state.id, { title: group.title, color: group.color });
        state.ready = true;
      } catch {
        layoutFailures++;
      }
    }
    const active = saved.tabs.findIndex((tab) => tab.active);
    if (active >= 0 && !live.activeSet) {
      try {
        await chrome.tabs.update(live.tabIds.get(active), { active: true });
        live.activeSet = true;
      } catch {
        layoutFailures++;
      }
    }
    targetTabId ??= live.tabIds.get(active >= 0 ? active : 0);
  }
  return { restored, failed: total - restored, layoutFailures, openedWindows, targetTabId };
}
