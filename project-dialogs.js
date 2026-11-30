import { updateProjectFromGroup, captureProject, deleteProject, editProject, listProjects, projectTabCount, restoreProject,
  saveProject } from './projects.js';
import { linkProjectGroup, liveProjectGroup, projectChanges, reconcileProjectInstances, unlinkProjectGroup } from './project-instances.js';
import { groupColors } from './shared.js';

export function setupProjectDialogs({ selection, currentWindowId, windowLabel, onSaved, onRestoreState, onOpened }) {
  const saveButton = document.querySelector('#save-project');
  const saveDialog = document.querySelector('#save-project-dialog');
  const name = document.querySelector('#project-name');
  const color = document.querySelector('#project-color');
  const saveStatus = document.querySelector('#save-project-status');
  const confirmSave = document.querySelector('#confirm-save-project');
  const cancelSave = document.querySelector('#cancel-save-project');
  const dialog = document.querySelector('#projects-dialog');
  const list = document.querySelector('#project-list');
  const back = document.querySelector('#back-projects');
  const close = document.querySelector('#close-projects');
  const currentWindow = document.querySelector('#project-current-window');
  const newWindow = document.querySelector('#project-new-window');
  const destinationNote = document.querySelector('#project-destination-note');
  const preview = document.querySelector('#project-preview');
  const title = document.querySelector('#project-preview-title');
  const counts = document.querySelector('#project-counts');
  const windows = document.querySelector('#project-windows');
  const footer = document.querySelector('#project-footer');
  const restore = document.querySelector('#restore-project');
  const restoreStatus = document.querySelector('#restore-project-status');
  const update = document.querySelector('#update-project');
  const editPreview = document.querySelector('#edit-preview-project');
  const editor = document.querySelector('#edit-project-dialog');
  const editName = document.querySelector('#edit-project-name');
  const editWindows = document.querySelector('#edit-project-windows');
  const editStatus = document.querySelector('#edit-project-status');
  const editActions = document.querySelector('#edit-project-actions');
  const confirmEdit = document.querySelector('#confirm-edit-project');
  const cancelEdit = document.querySelector('#cancel-edit-project');
  const deleteButton = document.querySelector('#delete-project');
  const deletion = document.querySelector('#confirm-delete-project');
  const deletePrompt = document.querySelector('#delete-project-prompt');
  const confirmDelete = document.querySelector('#confirm-delete-project-button');
  const cancelDelete = document.querySelector('#cancel-delete-project');
  const unfinished = new Map();
  const rows = new Map();
  const liveGroups = new Map();
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
  let draft;
  let project;
  let editing;
  let mutating = false;
  let saving = false;
  let restoring = false;
  let attempt = 0;
  let listRead = 0;
  let destination = 'new';
  let destinationChanged = false;
  color.append(...Object.entries(groupColors).map(([value, label]) => new Option(label, value)));

  function selectedTarget() {
    const current = destination === 'current';
    const windowId = current ? currentWindowId() : undefined;
    return { current, windowId, available: !current || windowId !== undefined };
  }

  function restoreKey(item, target = selectedTarget()) {
    return `${item.key}/${target.current ? target.windowId : 'new'}`;
  }

  function stateText(item) {
    const live = liveGroups.get(item.key);
    if (!live) return '未打开';
    return `已打开 · ${windowLabel(live.group.windowId)}${live.changes ? ` · 有 ${live.changes} 处变化` : ''}`;
  }

  function updatePreviewAction() {
    const target = selectedTarget();
    const pending = project && unfinished.get(restoreKey(project, target));
    const live = project && liveGroups.has(project.key);
    restore.textContent = pending ? '重试恢复' : live ? '切换到项目组' : target.current ? '打开到当前窗口' : '在新窗口打开';
    restore.disabled = restoring || !target.available;
    return pending;
  }

  function syncDestination() {
    if (!dialog.open) return;
    const target = selectedTarget();
    currentWindow.setAttribute('aria-pressed', String(target.current));
    newWindow.setAttribute('aria-pressed', String(!target.current));
    destinationNote.hidden = !target.current;
    destinationNote.textContent = target.available
      ? '项目会作为一个标签组打开在当前窗口末尾，已打开的项目会直接切换到它的标签组。'
      : '暂时找不到当前窗口，可以选择新窗口打开。';
    for (const { item } of rows.values()) updateProjectRow(item);
    updatePreviewAction();
  }

  function chooseDestination(value) {
    destination = value;
    destinationChanged = true;
    syncDestination();
    footer.hidden = preview.hidden;
    restoreStatus.textContent = updatePreviewAction()?.message ?? '';
    void chrome.storage.local.set({ projectOpenDestination: value }).catch(console.warn);
  }

  currentWindow.addEventListener('click', () => chooseDestination('current'));
  newWindow.addEventListener('click', () => chooseDestination('new'));

  function updateSaveButton() {
    confirmSave.disabled = saving || !draft?.windows.length || !name.value.trim();
  }

  function describe(item) {
    return `${projectTabCount(item)} 个标签页`;
  }

  saveButton.addEventListener('click', async () => {
    const current = ++attempt;
    draft = undefined;
    name.value = '';
    color.value = '';
    saveStatus.textContent = '正在读取所选标签页…';
    updateSaveButton();
    saveDialog.showModal();
    try {
      const captured = await captureProject(selection());
      if (current !== attempt || !saveDialog.open) return;
      draft = captured;
      if (captured.sourceGroup) {
        name.value = captured.sourceGroup.title;
        color.value = captured.sourceGroup.color ?? '';
      }
      const summary = captured.windows.length ? `将保存 ${describe(captured)}${captured.sourceGroup ? '，并关联当前标签组' : ''}`
        : '当前选择没有可保存的网页或本地文件。';
      saveStatus.textContent = captured.skipped && captured.windows.length
        ? `${summary} · ${captured.skipped} 个标签页未纳入` : summary;
      updateSaveButton();
    } catch {
      if (current === attempt && saveDialog.open) saveStatus.textContent = '暂时无法读取所选标签页，请关闭后重试。';
    }
  });

  cancelSave.addEventListener('click', () => saveDialog.close());
  saveDialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
  name.addEventListener('input', updateSaveButton);
  document.querySelector('#save-project-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (confirmSave.disabled) return;
    const projectName = name.value.trim();
    saving = true;
    updateSaveButton();
    cancelSave.disabled = true;
    name.disabled = true;
    color.disabled = true;
    saveStatus.textContent = '正在保存项目…';
    try {
      const key = await saveProject(projectName, color.value, draft.windows);
      if (draft.sourceGroup) await linkProjectGroup(key, draft.sourceGroup.id, draft.sourceGroup.windowId).catch(console.warn);
      saveDialog.close();
      onSaved(`已保存项目「${projectName}」${draft.sourceGroup ? '，已关联当前标签组' : ''}`);
    } catch (error) {
      saveStatus.textContent = /quota/i.test(error.message) ? '本机的扩展存储空间已满，项目未保存。' : '暂时无法保存项目，请重试。';
    } finally {
      saving = false;
      cancelSave.disabled = false;
      name.disabled = false;
      color.disabled = false;
      updateSaveButton();
    }
  });

  function text(tag, content, className) {
    const node = document.createElement(tag);
    node.textContent = content;
    if (className) node.className = className;
    return node;
  }

  function renderProjectWindows(item, editable = false) {
    return item.windows.map((window, index) => {
      const section = text('section', '', 'project-window');
      section.append(text('h4', `窗口 ${index + 1} · ${window.tabs.length} 个标签页`));
      const tabs = document.createElement('ol');
      for (const [position, tab] of window.tabs.entries()) {
        const row = document.createElement('li');
        row.title = tab.url;
        const content = editable ? text('span', tab.title || tab.url, 'project-edit-tab-text') : row;
        if (!editable) content.textContent = tab.title || tab.url;
        if (tab.pinned) content.append(' · ', text('span', '固定'));
        if (editable) {
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = true;
          checkbox.dataset.window = index;
          checkbox.dataset.position = position;
          const label = document.createElement('label');
          label.append(checkbox, content);
          row.append(label);
        }
        tabs.append(row);
      }
      section.append(tabs);
      return section;
    });
  }

  function showPreview(item) {
    project = item;
    const live = liveGroups.get(item.key);
    title.textContent = item.name;
    counts.textContent = `${describe(item)} · ${stateText(item)}`;
    windows.replaceChildren(...renderProjectWindows(item));
    list.hidden = true;
    preview.hidden = footer.hidden = back.hidden = false;
    restore.hidden = editPreview.hidden = false;
    update.hidden = !live?.changes;
    const pending = updatePreviewAction();
    restoreStatus.textContent = pending?.message ?? '';
    preview.scrollTop = 0;
    title.focus({ preventScroll: true });
  }

  function showList() {
    project = undefined;
    list.hidden = false;
    preview.hidden = footer.hidden = back.hidden = restore.hidden = editPreview.hidden = update.hidden = true;
  }

  function emptyList() {
    return text('p', '还没有项目。多选标签页或选中一个标签组后点「保存为项目」。', 'project-status');
  }

  function updateProjectRow(item) {
    const row = rows.get(item.key);
    if (!row) return;
    const target = selectedTarget();
    const pending = unfinished.get(restoreKey(item, target));
    const live = liveGroups.get(item.key);
    row.label.textContent = pending ? '重试' : live ? '切换到' : '打开';
    row.launch.disabled = restoring || !target.available;
    row.state.textContent = stateText(item);
    row.state.classList.toggle('open', Boolean(live));
    row.update.hidden = !live?.changes;
    row.note.hidden = !pending?.message;
    row.note.textContent = pending?.message ?? '';
  }

  function projectRow(item) {
    const row = text('div', '', 'project-item');
    const launch = text('button', '', 'project-open');
    launch.type = 'button';
    const info = text('span', '', 'project-item-meta');
    const note = text('span', '');
    const state = text('span', '', 'project-state');
    info.append(text('strong', item.name), text('span', `${describe(item)} · ${dateFormat.format(item.createdAt)}`), state, note);
    const label = text('span', '', 'project-open-label');
    launch.append(info, label);
    launch.addEventListener('click', () => void openProject(item, launch));
    const review = text('button', '预览', 'control-button project-preview-button');
    review.type = 'button';
    review.setAttribute('aria-label', `预览项目 ${item.name}`);
    review.addEventListener('click', () => showPreview(item));
    const edit = text('button', '编辑', 'control-button project-edit-button');
    edit.type = 'button';
    edit.setAttribute('aria-label', `编辑项目 ${item.name}`);
    edit.addEventListener('click', () => showEditor(item));
    const sync = text('button', '更新项目', 'control-button project-update-button');
    sync.type = 'button';
    sync.title = `用当前标签组里的页面更新项目 ${item.name}`;
    sync.addEventListener('click', () => void refreshProject(item, sync));
    const actions = text('div', '', 'project-item-actions');
    actions.append(review, edit, sync);
    row.append(launch, actions);
    rows.set(item.key, { item, node: row, launch, review, edit, update: sync, label, note, state });
    updateProjectRow(item);
    return row;
  }

  function replaceRow(item) {
    rows.get(item.key).node.replaceWith(projectRow(item));
  }

  async function openList() {
    const request = ++listRead;
    showList();
    rows.clear();
    liveGroups.clear();
    list.replaceChildren(text('p', '正在读取项目…', 'project-status'));
    dialog.showModal();
    syncDestination();
    try {
      const [projects, preference] = await Promise.all([listProjects(), chrome.storage.local.get('projectOpenDestination')]);
      await reconcileProjectInstances(projects).catch(console.warn);
      if (request !== listRead || !dialog.open) return;
      await Promise.all(projects.map(async (item) => {
        const live = await liveProjectGroup(item.key).catch(() => undefined);
        if (live) liveGroups.set(item.key, { ...live, changes: projectChanges(item, live.tabs) });
      }));
      if (request !== listRead || !dialog.open) return;
      if (!destinationChanged) destination = preference.projectOpenDestination === 'current' ? 'current' : 'new';
      const items = projects.map(projectRow);
      list.replaceChildren(...(items.length ? items : [emptyList()]));
      list.scrollTop = 0;
      syncDestination();
      if (document.activeElement === close) list.querySelector('.project-open:not(:disabled)')?.focus({ preventScroll: true });
    } catch {
      if (request === listRead && dialog.open) list.replaceChildren(text('p', '暂时无法读取项目，请关闭后重试。', 'project-status'));
    }
  }

  back.addEventListener('click', () => {
    const row = rows.get(project?.key);
    showList();
    (row?.review ?? close).focus();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (restoring) event.preventDefault(); });
  restore.addEventListener('click', () => { if (project) void openProject(project, restore); });
  update.addEventListener('click', () => { if (project) void refreshProject(project, update); });
  editPreview.addEventListener('click', () => { if (project) showEditor(project); });

  function setRestoreBusy(busy) {
    restoring = busy;
    back.disabled = close.disabled = currentWindow.disabled = newWindow.disabled = editPreview.disabled = update.disabled = busy;
    for (const { review, edit, update: sync } of rows.values()) review.disabled = edit.disabled = sync.disabled = busy;
    syncDestination();
    onRestoreState(busy);
  }

  async function openProject(item, initiator) {
    const target = selectedTarget();
    if (restoring || !target.available) return;
    const key = restoreKey(item, target);
    const label = preview.hidden ? `「${item.name}」` : '';
    restoreStatus.textContent = `${label}正在打开…`;
    setRestoreBusy(true);
    let targetTabId;
    try {
      if (!unfinished.has(key)) {
        const live = await liveProjectGroup(item.key);
        liveGroups.delete(item.key);
        if (live) {
          liveGroups.set(item.key, { ...live, changes: projectChanges(item, live.tabs) });
          if (live.group.collapsed) await chrome.tabGroups.update(live.group.id, { collapsed: false }).catch(() => {});
          targetTabId = (live.tabs.find((tab) => tab.active) ?? live.tabs[0])?.id;
        }
      }
      if (targetTabId === undefined) {
        const pending = unfinished.get(key) ?? { progress: {} };
        unfinished.set(key, pending);
        const result = await restoreProject(item, pending.progress, (done, total) => {
          restoreStatus.textContent = `${label}正在打开 ${done} / ${total} 个标签页…`;
        }, target.windowId);
        if (result.groupId !== undefined) {
          await linkProjectGroup(item.key, result.groupId, result.windowId).catch(console.warn);
          liveGroups.set(item.key, { group: { id: result.groupId, windowId: result.windowId }, tabs: [], changes: 0 });
        }
        if (result.targetUnavailable) {
          pending.message = '当前窗口暂时不可用，可改选新窗口。';
        } else {
          const details = [target.current ? `已在当前窗口打开 ${result.restored} 个标签页` : `已在新窗口打开 ${result.restored} 个标签页`];
          if (result.failed) details.push(`${result.failed} 个标签页未打开`);
          if (result.layoutFailures) details.push('标签组未能完整建立，可重试');
          pending.message = details.join(' · ');
        }
        if (!result.failed && !result.layoutFailures) {
          unfinished.delete(key);
          targetTabId = result.targetTabId;
        }
      }
    } catch {
      (unfinished.get(key) ?? (unfinished.set(key, { progress: {} }), unfinished.get(key))).message = '打开未完成，可以继续重试。';
    } finally {
      setRestoreBusy(false);
    }
    if (targetTabId !== undefined) {
      dialog.close();
      onOpened(targetTabId);
      return;
    }
    restoreStatus.textContent = `${label}${unfinished.get(key)?.message ?? '暂时无法打开项目，请重试。'}`;
    footer.hidden = false;
    syncDestination();
    initiator.focus({ preventScroll: true });
  }

  async function refreshProject(item, initiator) {
    if (mutating) return;
    mutating = true;
    footer.hidden = false;
    restoreStatus.textContent = `正在用当前标签组更新「${item.name}」…`;
    try {
      const live = await liveProjectGroup(item.key);
      if (!live) throw new Error('Group closed');
      const updated = await updateProjectFromGroup(item, live.tabs);
      liveGroups.set(item.key, { ...live, changes: projectChanges(updated, live.tabs) });
      discardRestoreProgress(item.key);
      replaceRow(updated);
      restoreStatus.textContent = `已用当前标签组更新「${updated.name}」`;
      if (project?.key === item.key) showPreview(updated);
    } catch (error) {
      restoreStatus.textContent = error.message === 'Project changed' ? '项目已变化，请重新打开项目列表。'
        : error.message === 'Group closed' ? '这个项目的标签组已经关闭，无法更新。' : '暂时无法更新项目，请重试。';
    } finally {
      mutating = false;
    }
  }

  function retainedTabs() {
    const retained = editing.windows.map(() => new Set());
    for (const checkbox of editWindows.querySelectorAll('input:checked')) {
      retained[Number(checkbox.dataset.window)].add(Number(checkbox.dataset.position));
    }
    return retained;
  }

  function updateEditControls() {
    const retained = editWindows.querySelectorAll('input:checked').length;
    const editable = !mutating && deletion.hidden;
    editName.disabled = !editable;
    for (const checkbox of editWindows.querySelectorAll('input')) checkbox.disabled = !editable;
    confirmEdit.disabled = !editable || !retained || !editName.value.trim();
    deleteButton.disabled = cancelEdit.disabled = confirmDelete.disabled = cancelDelete.disabled = mutating;
    return retained;
  }

  function showEditor(item) {
    if (restoring || mutating || editor.open) return;
    editing = item;
    editName.value = item.name;
    editWindows.replaceChildren(...renderProjectWindows(item, true));
    setDeleteConfirmation(false);
    updateEditStatus();
    editor.showModal();
    editWindows.scrollTop = 0;
    editName.select();
  }

  function setDeleteConfirmation(confirming) {
    deletion.hidden = !confirming;
    editActions.hidden = confirming;
    updateEditControls();
  }

  function updateEditStatus() {
    const retained = updateEditControls();
    editStatus.textContent = retained ? `勾选要保留的标签页 · 已选 ${retained} 个` : '请至少保留一个标签页。';
  }

  function discardRestoreProgress(key) {
    for (const restore of unfinished.keys()) if (restore.startsWith(`${key}/`)) unfinished.delete(restore);
  }

  function editError(error, fallback) {
    editStatus.textContent = error.message === 'Project changed' ? '项目已变化，请重新打开项目列表。' : fallback;
  }

  cancelEdit.addEventListener('click', () => editor.close());
  editName.addEventListener('input', updateEditStatus);
  editWindows.addEventListener('change', updateEditStatus);
  deleteButton.addEventListener('click', () => {
    deletePrompt.textContent = `删除项目「${editing.name}」？快照会从页间移除，已打开的标签组会保留为普通标签组。`;
    editStatus.textContent = '';
    setDeleteConfirmation(true);
    cancelDelete.focus();
  });
  cancelDelete.addEventListener('click', () => {
    setDeleteConfirmation(false);
    updateEditStatus();
    deleteButton.focus();
  });
  editor.addEventListener('cancel', (event) => {
    if (mutating || !deletion.hidden) event.preventDefault();
    if (!mutating && !deletion.hidden) cancelDelete.click();
  });
  editor.addEventListener('close', () => {
    if (editor.open) return;
    editing = undefined;
    editWindows.replaceChildren();
  });

  document.querySelector('#edit-project-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (confirmEdit.disabled) return;
    const original = editing;
    mutating = true;
    updateEditControls();
    try {
      const updated = await editProject(original, editName.value.trim(), retainedTabs());
      const live = liveGroups.get(original.key);
      if (live) {
        live.group = { ...live.group, title: updated.name };
        await chrome.tabGroups.update(live.group.id, { title: updated.name }).catch(() => {});
      }
      if (projectTabCount(updated) !== projectTabCount(original)) discardRestoreProgress(original.key);
      replaceRow(updated);
      editor.close();
      if (project?.key === original.key) showPreview(updated);
      else rows.get(updated.key).edit.focus({ preventScroll: true });
    } catch (error) {
      editError(error, '暂时无法保存修改，请重试。');
    } finally {
      mutating = false;
      updateEditControls();
    }
  });

  confirmDelete.addEventListener('click', async () => {
    const item = editing;
    mutating = true;
    updateEditControls();
    try {
      await deleteProject(item);
      await unlinkProjectGroup(item.key).catch(console.warn);
      liveGroups.delete(item.key);
      discardRestoreProgress(item.key);
      const { node } = rows.get(item.key);
      const neighbor = node.nextElementSibling ?? node.previousElementSibling;
      node.remove();
      rows.delete(item.key);
      if (!rows.size) list.replaceChildren(emptyList());
      editor.close();
      showList();
      restoreStatus.textContent = `已删除项目「${item.name}」，已打开的标签组保留为普通标签组`;
      footer.hidden = false;
      (neighbor?.querySelector('.project-edit-button') ?? close).focus();
    } catch (error) {
      editError(error, '暂时无法删除项目，请重试。');
    } finally {
      mutating = false;
      updateEditControls();
    }
  });

  function refresh(item) {
    if (!rows.has(item.key)) return;
    discardRestoreProgress(item.key);
    const live = liveGroups.get(item.key);
    if (live) live.changes = projectChanges(item, live.tabs);
    replaceRow(item);
    if (project?.key === item.key) showPreview(item);
  }

  return { openList, syncDestination, refresh, get open() { return saveDialog.open || dialog.open || editor.open; },
    get restoring() { return restoring; } };
}
