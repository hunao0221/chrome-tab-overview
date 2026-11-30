import { captureProject, deleteProject, editProject, listProjects, projectTabCount, restoreProject, saveProject } from './projects.js';

export function setupProjectDialogs({ selection, currentWindowId, onSaved, onRestoreState, onOpened }) {
  const saveButton = document.querySelector('#save-project');
  const saveDialog = document.querySelector('#save-project-dialog');
  const name = document.querySelector('#project-name');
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

  function selectedTarget() {
    const current = destination === 'current';
    const windowId = current ? currentWindowId() : undefined;
    return { current, windowId, available: !current || windowId !== undefined };
  }

  function restoreKey(item, target = selectedTarget()) {
    return `${item.key}/${target.current ? target.windowId : 'new'}`;
  }

  function updatePreviewAction() {
    const target = selectedTarget();
    const pending = project && unfinished.get(restoreKey(project, target));
    restore.textContent = pending ? '重试恢复' : target.current ? '打开到当前窗口' : '恢复到新窗口';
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
      ? '多窗口项目的标签会集中打开在当前窗口。'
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
    return `${item.windows.length} 个窗口 · ${projectTabCount(item)} 个标签页`;
  }

  saveButton.addEventListener('click', async () => {
    const current = ++attempt;
    draft = undefined;
    name.value = '';
    saveStatus.textContent = '正在读取所选标签页…';
    updateSaveButton();
    saveDialog.showModal();
    try {
      const captured = await captureProject(selection());
      if (current !== attempt || !saveDialog.open) return;
      draft = captured;
      const summary = captured.windows.length ? `将保存 ${describe(captured)}` : '当前选择没有可保存的网页或本地文件。';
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
    saveStatus.textContent = '正在保存项目…';
    try {
      await saveProject(projectName, draft.windows);
      saveDialog.close();
      onSaved(projectName);
    } catch (error) {
      saveStatus.textContent = /quota/i.test(error.message) ? '本机的扩展存储空间已满，项目未保存。' : '暂时无法保存项目，请重试。';
    } finally {
      saving = false;
      cancelSave.disabled = false;
      name.disabled = false;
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
        const group = window.groups[tab.group];
        if (group) {
          const label = text('span', group.title || '未命名标签组', 'native-group-label');
          label.dataset.groupColor = group.color;
          content.append(' · ', label);
        }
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
    title.textContent = item.name;
    counts.textContent = describe(item);
    windows.replaceChildren(...renderProjectWindows(item));
    list.hidden = true;
    preview.hidden = footer.hidden = back.hidden = false;
    restore.hidden = editPreview.hidden = false;
    const pending = updatePreviewAction();
    restoreStatus.textContent = pending?.message ?? '';
    preview.scrollTop = 0;
    title.focus({ preventScroll: true });
  }

  function showList() {
    project = undefined;
    list.hidden = false;
    preview.hidden = footer.hidden = back.hidden = restore.hidden = editPreview.hidden = true;
  }

  function emptyList() {
    return text('p', '还没有项目。多选标签页后点「保存为项目」。', 'project-status');
  }

  function updateProjectRow(item) {
    const row = rows.get(item.key);
    if (!row) return;
    const target = selectedTarget();
    const pending = unfinished.get(restoreKey(item, target));
    row.label.textContent = pending ? '重试' : '打开';
    row.launch.disabled = restoring || !target.available;
    row.note.hidden = !pending?.message;
    row.note.textContent = pending?.message ?? '';
  }

  function projectRow(item) {
    const row = text('div', '', 'project-item');
    const launch = text('button', '', 'project-open');
    launch.type = 'button';
    const info = text('span', '', 'project-item-meta');
    const note = text('span', '');
    info.append(text('strong', item.name), text('span', `${describe(item)} · ${dateFormat.format(item.createdAt)}`), note);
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
    row.append(launch, review, edit);
    rows.set(item.key, { item, node: row, launch, review, edit, label, note });
    updateProjectRow(item);
    return row;
  }

  async function openList() {
    const request = ++listRead;
    showList();
    rows.clear();
    list.replaceChildren(text('p', '正在读取项目…', 'project-status'));
    dialog.showModal();
    syncDestination();
    try {
      const [projects, preference] = await Promise.all([listProjects(), chrome.storage.local.get('projectOpenDestination')]);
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
  editPreview.addEventListener('click', () => { if (project) showEditor(project); });

  function setRestoreBusy(busy) {
    restoring = busy;
    back.disabled = close.disabled = currentWindow.disabled = newWindow.disabled = editPreview.disabled = busy;
    for (const { review, edit } of rows.values()) review.disabled = edit.disabled = busy;
    syncDestination();
    onRestoreState(busy);
  }

  async function openProject(item, initiator) {
    const target = selectedTarget();
    if (restoring || !target.available) return;
    const key = restoreKey(item, target);
    const pending = unfinished.get(key) ?? { progress: [] };
    unfinished.set(key, pending);
    footer.hidden = false;
    const label = preview.hidden ? `「${item.name}」` : '';
    restoreStatus.textContent = `${label}正在恢复…`;
    setRestoreBusy(true);
    let targetTabId;
    try {
      const result = await restoreProject(item, pending.progress, (done, total) => {
        restoreStatus.textContent = `${label}正在恢复 ${done} / ${total} 个标签页…`;
      }, target.windowId);
      if (result.targetUnavailable) {
        pending.message = '当前窗口暂时不可用，可改选新窗口。';
      } else {
        const details = [target.current ? `已在当前窗口打开 ${result.restored} 个标签页`
          : `已恢复 ${result.openedWindows} 个窗口、${result.restored} 个标签页`];
        if (result.failed) details.push(`${result.failed} 个标签页未打开`);
        if (result.layoutFailures) details.push(`${result.layoutFailures} 处窗口结构待恢复`);
        pending.message = details.join(' · ');
      }
      if (!result.failed && !result.layoutFailures) {
        unfinished.delete(key);
        targetTabId = result.targetTabId;
      }
    } catch {
      pending.message = '恢复未完成，可以继续重试。';
    } finally {
      setRestoreBusy(false);
    }
    if (targetTabId !== undefined) {
      dialog.close();
      onOpened(targetTabId);
      return;
    }
    restoreStatus.textContent = `${label}${pending.message}`;
    syncDestination();
    initiator.focus({ preventScroll: true });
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
    if (restoring || editor.open) return;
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
    deletePrompt.textContent = `删除「${editing.name}」的快照？`;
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
      if (projectTabCount(updated) !== projectTabCount(original)) discardRestoreProgress(original.key);
      const previousRow = rows.get(original.key).node;
      previousRow.replaceWith(projectRow(updated));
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
      discardRestoreProgress(item.key);
      const { node } = rows.get(item.key);
      const neighbor = node.nextElementSibling ?? node.previousElementSibling;
      node.remove();
      rows.delete(item.key);
      if (!rows.size) list.replaceChildren(emptyList());
      editor.close();
      showList();
      restoreStatus.textContent = `已删除项目「${item.name}」`;
      footer.hidden = false;
      (neighbor?.querySelector('.project-edit-button') ?? close).focus();
    } catch (error) {
      editError(error, '暂时无法删除项目，请重试。');
    } finally {
      mutating = false;
      updateEditControls();
    }
  });

  return { openList, syncDestination, get open() { return saveDialog.open || dialog.open || editor.open; },
    get restoring() { return restoring; } };
}
