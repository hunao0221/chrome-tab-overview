export const restoreAccess = { permissions: ['sessions'] };

const sessionId = (session) => session.tab?.sessionId ?? session.window?.sessionId;

export async function closedSessionIds() {
  if (!await chrome.permissions.contains(restoreAccess)) return null;
  const sessions = await chrome.sessions.getRecentlyClosed();
  return new Set(sessions.map(sessionId));
}

export async function findClosedSession(tab, previousIds) {
  const sessions = await chrome.sessions.getRecentlyClosed();
  const matches = sessions.filter(({ tab: closed }) => closed?.sessionId &&
    !previousIds.has(closed.sessionId) && closed.url === tab.url &&
    closed.index === tab.index && closed.pinned === tab.pinned);
  return matches.length === 1 ? matches[0].tab.sessionId : undefined;
}

export async function restoreClosedTab(tab, closedSessionId, replacementWindows) {
  const windowId = replacementWindows?.get(tab.windowId) ?? tab.windowId;
  const original = await chrome.windows.get(windowId).catch(() => null);
  if (closedSessionId && (!replacementWindows || original?.type === 'normal') && await chrome.permissions.contains(restoreAccess)) {
    const overview = await chrome.tabs.getCurrent();
    const restored = await chrome.sessions.restore(closedSessionId).catch(() => null);
    if (restored) {
      if (replacementWindows && restored.tab?.id !== undefined &&
        (restored.tab.windowId !== windowId || restored.tab.index !== tab.index)) {
        // A successful native restore already reopened the tab. Never reopen it again if moving fails.
        await chrome.tabs.move(restored.tab.id, { windowId, index: tab.index }).catch(() => {});
      }
      if (overview) await chrome.windows.update(overview.windowId, { focused: true }).catch(() => {});
      return 'session';
    }
  }

  const url = tab.url || tab.pendingUrl || 'chrome://newtab/';
  if (/^javascript:/i.test(url)) throw new Error('Unsupported tab URL');
  if (original?.type === 'normal') {
    try {
      await chrome.tabs.create({ url, windowId, index: tab.index, pinned: tab.pinned, active: false });
      return 'url';
    } catch (error) {
      if (await chrome.windows.get(windowId).catch(() => null)) throw error;
    }
  }

  const win = await chrome.windows.create({ url, focused: false });
  replacementWindows?.set(tab.windowId, win.id);
  if (tab.pinned && win.tabs?.[0]) await chrome.tabs.update(win.tabs[0].id, { pinned: true }).catch(() => {});
  return 'url';
}
