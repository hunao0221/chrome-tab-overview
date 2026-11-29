import { canPreview } from './shared.js';

export function protectedTab(tab) {
  return tab.pinned || tab.audible;
}

export function duplicateGroups(windows, recentTabs = []) {
  const recent = new Map(recentTabs.map((id, index) => [id, index]));
  const byUrl = new Map();
  windows.forEach((win, windowIndex) => {
    for (const tab of win.tabs) {
      if (!canPreview(tab)) continue;
      if (!byUrl.has(tab.url)) byUrl.set(tab.url, []);
      byUrl.get(tab.url).push({ tab, win, windowIndex });
    }
  });

  return [...byUrl.entries()].filter(([, entries]) => entries.length > 1).map(([url, entries]) => {
    entries.sort((a, b) => Number(Boolean(protectedTab(b.tab))) - Number(Boolean(protectedTab(a.tab))) ||
      (recent.get(a.tab.id) ?? recent.size) - (recent.get(b.tab.id) ?? recent.size) ||
      Number(b.tab.active) - Number(a.tab.active));
    return { url, entries };
  });
}

export async function moveTabsToWindow(tabs, windowId) {
  const moved = [];
  const failed = [];
  let pinFailures = 0;
  for (const { id } of tabs) {
    try {
      const current = await chrome.tabs.get(id);
      if (current.windowId === windowId) continue;
      let destinationTab;
      if (windowId === undefined) {
        const created = await chrome.windows.create({ tabId: id, type: 'normal', focused: false });
        windowId = created.id;
        destinationTab = created.tabs?.find((tab) => tab.id === id);
      } else {
        const index = current.pinned ? (await chrome.tabs.query({ windowId, pinned: true })).length : -1;
        destinationTab = await chrome.tabs.move(id, { windowId, index });
      }
      moved.push(id);
      if ((destinationTab?.pinned ?? false) !== current.pinned) {
        await chrome.tabs.update(id, { pinned: current.pinned }).catch(() => pinFailures++);
      }
    } catch {
      failed.push(id);
    }
  }
  return { moved, failed, pinFailures };
}

export async function assignTabGroup(tabs, { windowId, groupId, shared, title, color }) {
  const failed = [];
  const candidates = [];
  let pinned = 0;
  // Validate the destination and tabs again after the user confirms the move count.
  const target = groupId === undefined ? null : await chrome.tabGroups.get(groupId).catch(() => null);
  if (groupId !== undefined && (!target || target.windowId !== windowId || Boolean(target.shared) !== Boolean(shared))) {
    return { joined: 0, failed: tabs.map(({ id }) => id), pinned, destinationChanged: true };
  }
  const live = await chrome.tabs.query({ windowType: 'normal' }).catch(() => []);
  const byId = new Map(live.map((tab) => [tab.id, tab]));
  for (const tab of tabs) {
    const current = byId.get(tab.id);
    if (!current || current.incognito) failed.push(tab.id);
    else if (current.pinned) pinned++;
    else if (groupId !== undefined && current.groupId === groupId) continue;
    else if (tab.windowId === windowId && current.windowId !== windowId) failed.push(tab.id);
    else candidates.push(tab.id);
  }
  if (!candidates.length) return { joined: 0, failed, pinned };

  const id = await chrome.tabs.group({ tabIds: candidates,
    ...(groupId === undefined ? { createProperties: { windowId } } : { groupId }) }).catch(() => undefined);
  if (id === undefined) return { joined: 0, failed: [...failed, ...candidates], pinned };
  let appearanceFailed = false;
  if (groupId === undefined) {
    appearanceFailed = !await chrome.tabGroups.update(id, { title, color }).catch(() => null);
  }
  return { joined: candidates.length, failed, pinned, appearanceFailed };
}
