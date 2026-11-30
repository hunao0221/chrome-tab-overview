// Context menu and drag & drop for tab cards and group cards.
export async function restoreArrangement(records, dropAnchor) {
  const ascending = [...records].sort((a, b) => a.index - b.index);
  // After a same-window insertion, restore tabs pulled toward the start from right to left.
  const ordered = dropAnchor && records.every(({ windowId }) => windowId === dropAnchor.windowId)
    ? [...ascending.filter(({ index }) => index > dropAnchor.index).reverse(), ...ascending.filter(({ index }) => index <= dropAnchor.index)]
    : ascending;
  let restored = 0;
  for (const record of ordered) {
    try {
      await chrome.tabs.move(record.id, { windowId: record.windowId, index: record.index });
      await chrome.tabs.update(record.id, { pinned: record.pinned });
      if (record.groupId >= 0) await chrome.tabs.group({ tabIds: [record.id], groupId: record.groupId }).catch(() => {});
      restored++;
    } catch {
      // The tab or its group may have been closed since.
    }
  }
  return `已撤销，${restored} 个标签页回到原位`;
}

export function setupCardInteractions(app) {
  const { groups, menu, dropZone } = app;
  let menuFocus;
  let dragged;
  let dropTarget;

  function scope(tab) {
    return app.selectedTabs.has(tab.id) ? app.selectedTabsInOrder() : [tab];
  }

  async function snapshot(tabs) {
    const records = [];
    for (const tab of tabs) {
      const live = await chrome.tabs.get(tab.id).catch(() => null);
      if (live) records.push({ id: live.id, windowId: live.windowId, index: live.index, pinned: live.pinned, groupId: live.groupId });
    }
    return records;
  }

  async function arrange(message, tabs, change, dropAnchorId) {
    const records = await snapshot(tabs);
    const dropAnchor = dropAnchorId === undefined ? undefined : await chrome.tabs.get(dropAnchorId).catch(() => undefined);
    const result = await change(records);
    app.pushUndo(result ? `${message} · ${result}` : message, () => restoreArrangement(records, dropAnchor));
    app.scheduleRefresh();
  }

  async function moveBesideTab(records, targetId, after) {
    const moved = [];
    const failed = [];
    // The sidebar can still show the order from before an undo. Use Chrome's current indices.
    const byWindow = new Map();
    for (const record of records) {
      if (!byWindow.has(record.windowId)) byWindow.set(record.windowId, []);
      byWindow.get(record.windowId).push(record);
    }
    const ordered = [...byWindow.values()].flatMap((tabs) => tabs.sort((a, b) => a.index - b.index));
    // Each move inserts beside the same tab. Inserting after it builds the block from right to left.
    if (after) ordered.reverse();
    for (const { id } of ordered) {
      try {
        const [tab, target] = await Promise.all([chrome.tabs.get(id), chrome.tabs.get(targetId)]);
        const targetShifts = tab.windowId === target.windowId && tab.index < target.index;
        const index = target.index + Number(after) - Number(targetShifts);
        await chrome.tabs.move(id, { windowId: target.windowId, index });
        moved.push(id);
      } catch {
        failed.push(id);
      }
    }
    return { moved, failed };
  }

  async function moveToNewWindow(tabs) {
    const records = await snapshot(tabs);
    const { moved, failed, pinFailures } = await app.moveTabsToWindow(tabs, undefined);
    const details = [`${moved.length} 个标签页`, failed.length ? `${failed.length} 个未能移动` : '', pinFailures ? `${pinFailures} 个固定状态未保留` : '']
      .filter(Boolean).join(' · ');
    app.pushUndo(`已移到新窗口 · ${details}`, () => restoreArrangement(records));
    app.scheduleRefresh();
  }

  async function joinGroup(tabs, group) {
    const records = await snapshot(tabs);
    const { joined, failed, pinned } = await app.assignTabGroup(tabs, { windowId: group.windowId, groupId: group.id, shared: group.shared });
    const synced = joined ? await app.syncProjectForGroup(group.id) : undefined;
    app.pushUndo(`已将 ${joined} 个标签页加入「${app.groupTitle(group)}」` + (pinned ? ` · ${pinned} 个固定标签页保留原位` : '')
      + (synced ? ` · 已更新项目「${synced.name}」` : '') + (failed.length ? ` · ${failed.length} 个未能加入` : ''), () => restoreArrangement(records));
    app.scheduleRefresh();
  }

  async function ungroup(tabs) {
    await arrange(`已取消 ${tabs.length} 个标签页的分组`, tabs, async () => {
      await chrome.tabs.ungroup(tabs.map(({ id }) => id));
    });
  }

  async function togglePinned(tabs) {
    const records = await snapshot(tabs);
    const pin = !tabs.every((tab) => tab.pinned);
    let changed = 0;
    for (const tab of tabs) await chrome.tabs.update(tab.id, { pinned: pin }).then(() => changed++, () => {});
    app.pushUndo(`${pin ? '已固定' : '已取消固定'} ${changed} 个标签页`, () => restoreArrangement(records));
    app.scheduleRefresh();
  }

  async function toggleCollapsed(group) {
    await chrome.tabGroups.update(group.id, { collapsed: !group.collapsed }).catch(() => {});
    app.scheduleRefresh();
  }

  async function moveGroup(group, windowId) {
    const records = await snapshot(app.groupTabs(group.id));
    await chrome.tabGroups.move(group.id, { windowId, index: -1 }).catch(() => {});
    app.pushUndo(`已移动标签组「${app.groupTitle(group)}」`, async () => {
      await chrome.tabGroups.move(group.id, { windowId: group.windowId, index: group.index }).catch(() => {});
      await restoreArrangement(records);
      return '已撤销，标签组回到原位';
    });
    app.scheduleRefresh();
  }

  function itemsFor(target) {
    if (target.type === 'tab') {
      const tabs = scope(target.tab);
      const many = tabs.length > 1;
      const allPinned = tabs.every((tab) => tab.pinned);
      return [
        { label: many ? (allPinned ? '取消固定这些标签页' : '固定这些标签页') : allPinned ? '取消固定' : '固定', run: () => void togglePinned(tabs) },
        { label: many ? `移到新窗口（${tabs.length} 个）` : '移到新窗口', run: () => void moveToNewWindow(tabs) },
        { label: many ? '加入标签组…' : '加入标签组…', run: () => { app.selectTabs(tabs); app.openGroupDialog(); } },
        ...(target.tab.groupId >= 0 ? [{ label: '从标签组移出', run: () => void ungroup([target.tab]) }] : []),
        { label: '复制网址', run: () => void navigator.clipboard.writeText(tabs.map((tab) => tab.url).join('\n')).then(() => app.setNotice('已复制网址'), () => app.setNotice('无法复制网址。')) },
        { label: '关闭同窗口其他标签页', run: () => void app.closeOthers(target.tab) },
        { label: many ? `关闭 ${tabs.length} 个标签页` : '关闭标签页', danger: true, run: () => void app.closeTabs(tabs) },
      ];
    }
    if (target.type === 'group') {
      const tabs = app.groupTabs(target.group.id);
      const foldLabel = target.group.collapsed ? '展开标签组' : '折叠标签组';
      return [
        { label: app.panelMode ? `在 Chrome 标签栏中${foldLabel}` : foldLabel, run: () => void toggleCollapsed(target.group) },
        { label: '移到新窗口', run: () => void moveGroup(target.group, undefined) },
        { label: '取消分组', run: () => void ungroup(tabs) },
        { label: '关闭组内标签页', danger: true, run: () => void app.closeTabs(tabs) },
      ];
    }
    const tabs = target.tabs;
    return [
      { label: '移到新窗口', run: () => void moveToNewWindow(tabs) },
      { label: '加入标签组…', run: () => { app.selectTabs(tabs); app.openGroupDialog(); } },
      { label: '关闭这些标签页', danger: true, run: () => void app.closeTabs(tabs) },
    ];
  }

  function hideMenu(restoreFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    document.removeEventListener('pointerdown', outside, true);
    if (restoreFocus) menuFocus?.focus({ preventScroll: true });
  }

  function outside(event) {
    if (!menu.contains(event.target)) hideMenu();
  }

  function showMenu(items, x, y) {
    menuFocus = document.activeElement;
    menu.replaceChildren(...items.map((item) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.textContent = item.label;
      if (item.danger) button.className = 'danger';
      button.addEventListener('click', () => { hideMenu(true); item.run(); });
      return button;
    }));
    menu.hidden = false;
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, innerHeight - height - 8))}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside, true);
  }

  menu.addEventListener('keydown', (event) => {
    const buttons = [...menu.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hideMenu(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    } else if (event.key === 'Tab') {
      hideMenu(true);
    }
  });
  groups.addEventListener('scroll', () => hideMenu(), true);
  window.addEventListener('blur', () => hideMenu());
  window.addEventListener('resize', () => hideMenu());

  groups.addEventListener('contextmenu', (event) => {
    const tile = event.target.closest('.tile');
    const target = app.busy() ? undefined : app.describeTile(tile);
    if (!tile || !target) return;
    event.preventDefault();
    showMenu(itemsFor(target), event.clientX, event.clientY);
  });

  function clearDropTarget() {
    dropTarget?.element.classList.remove('drop-target', 'drop-before', 'drop-after');
    dropTarget = undefined;
  }

  function endDrag() {
    clearDropTarget();
    dragged?.element.classList.remove('dragging');
    dragged = undefined;
    dropZone.hidden = true;
    document.body.classList.remove('dragging-active');
  }

  groups.addEventListener('dragstart', (event) => {
    const tile = event.target.closest('.tile');
    const target = tile && app.describeTile(tile);
    if (!target || app.busy()) { event.preventDefault(); return; }
    if (target.type === 'group') dragged = { kind: 'group', group: target.group, element: tile };
    else {
      const tabs = target.type === 'tab' ? scope(target.tab) : target.tabs;
      dragged = { kind: 'tabs', tabs, element: tile };
      event.dataTransfer.setData('text/plain', tabs[0].url);
    }
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-tab-overview', '');
    tile.classList.add('dragging');
    dropZone.hidden = false;
    document.body.classList.add('dragging-active');
  });
  groups.addEventListener('dragend', endDrag);

  function targetAt(element) {
    const groupTile = element.closest('.tile.native-group');
    if (groupTile) {
      if (dragged.kind === 'group') return;
      const group = app.nativeGroup(Number(groupTile.dataset.itemKey.slice(6)));
      if (group) return { type: 'group', group, element: groupTile };
    }
    const card = element.closest('.card');
    if (card) {
      const tab = app.findTab(Number(card.querySelector('.tab-open')?.dataset.tabId));
      if (dragged.kind === 'group' || dragged.tabs.some(({ id }) => id === tab?.id)) return;
      if (tab) return { type: 'position', tab, element: card };
    }
    const section = element.closest('.window');
    if (!section) return;
    const windowId = app.windowOfSection(section);
    const changesWindow = dragged.kind === 'group' ? dragged.group.windowId !== windowId
      : dragged.tabs.some((tab) => tab.windowId !== windowId);
    if (changesWindow) return { type: 'window', windowId, element: element.closest('.panel-window-header') ?? section };
  }

  function isAfter(event, element) {
    const bounds = element.getBoundingClientRect();
    return app.panelMode ? event.clientY >= bounds.top + bounds.height / 2 : event.clientX >= bounds.left + bounds.width / 2;
  }

  groups.addEventListener('dragover', (event) => {
    if (!dragged) return;
    const target = targetAt(event.target);
    if (!target) { clearDropTarget(); return; }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropTarget?.element !== target.element) {
      clearDropTarget();
      dropTarget = target;
      if (target.type !== 'position' || !app.panelMode) target.element.classList.add('drop-target');
    }
    if (target.type === 'position') {
      const after = isAfter(event, target.element);
      target.element.classList.toggle('drop-before', !after);
      target.element.classList.toggle('drop-after', after);
    }
  });
  groups.addEventListener('dragleave', (event) => {
    if (dropTarget && !dropTarget.element.contains(event.relatedTarget)) clearDropTarget();
  });
  groups.addEventListener('drop', (event) => {
    if (!dragged) return;
    event.preventDefault();
    const target = targetAt(event.target);
    if (!target) { endDrag(); return; }
    if (dragged.kind === 'group') {
      void moveGroup(dragged.group, target.windowId);
      endDrag();
      return;
    }
    const tabs = dragged.tabs;
    if (target.type === 'group') {
      void joinGroup(tabs, target.group);
    } else if (target.type === 'position') {
      const after = isAfter(event, target.element);
      void arrange(`已移动 ${tabs.length} 个标签页`, tabs, async (records) => {
        const { moved, failed } = await moveBesideTab(records, target.tab.id, after);
        const failedCount = tabs.length - records.length + failed.length;
        return `${moved.length} 个标签页` + (failedCount ? ` · ${failedCount} 个未能移动` : '');
      }, target.tab.id);
    } else if (target.type === 'window') {
      void arrange(`已移动 ${tabs.length} 个标签页`, tabs, async () => {
        const { moved, failed } = await app.moveTabsToWindow(tabs, target.windowId);
        return `${moved.length} 个标签页` + (failed.length ? ` · ${failed.length} 个未能移动` : '');
      });
    }
    endDrag();
  });
  dropZone.addEventListener('dragover', (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; });
  dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    if (dragged?.kind === 'tabs') void moveToNewWindow(dragged.tabs);
    endDrag();
  });
}
