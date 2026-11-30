// End-to-end checks against the installed Google Chrome in a throwaway profile.
// Usage: cd tests && npm install && node e2e.cjs
// Defaults to the extension folder one level up. Set TAB_OVERVIEW_EXTENSION_DIR to test a package.
// Branded Chrome builds load the extension through CDP because they ignore --load-extension.
const { chromium } = require('playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXT = path.resolve(process.env.TAB_OVERVIEW_EXTENSION_DIR || path.join(__dirname, '..'));
const results = [];
const expect = (name, condition, detail = '') => {
  results.push({ name, failed: !condition });
  console.log(`  ${condition ? 'ok' : 'FAIL'}: ${name}${condition || !detail ? '' : ` — ${detail}`}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launch() {
  const context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'tab-overview-e2e-')), {
    channel: 'chrome',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check'],
  });
  const bootstrap = await context.newPage();
  const { id } = await (await context.browser().newBrowserCDPSession()).send('Extensions.loadUnpacked', { path: EXT });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  if (new URL(worker.url()).host !== id) throw new Error('unexpected extension loaded');
  await bootstrap.close();
  return { context, id, evaluate: (expression) => worker.evaluate(expression) };
}

async function main() {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<title>页间测试 ${req.url}</title><h1>${req.url}</h1>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let context;
  try {
    const browser = await launch();
    context = browser.context;
    await runTests({ ...browser, base });
  } finally {
    await context?.close();
    server.close();
  }
}

async function runTests({ context, id, evaluate, base }) {
  console.log('extension', id);
  await evaluate(`chrome.storage.local.set({ groupBySite: false })`);

  const windowA = await evaluate(`chrome.windows.create({ url: ${JSON.stringify([base + '/a1', base + '/a2', base + '/a3', base + '/a4'])}, focused: true })`);
  const tabsA = await evaluate(`chrome.tabs.query({ windowId: ${windowA.id} })`);
  await evaluate(`(async () => { const blanks = await chrome.tabs.query({ windowId: ${windowA.id}, url: 'about:blank' }); if (blanks.length) await chrome.tabs.remove(blanks.map((t) => t.id)); })()`);
  await evaluate(`chrome.tabs.update(${tabsA[0].id}, { pinned: true })`);
  const windowB = await evaluate(`chrome.windows.create({ url: ${JSON.stringify([base + '/b1', base + '/b2'])}, focused: false })`);
  const groupB = await evaluate(`(async () => { const tabs = await chrome.tabs.query({ windowId: ${windowB.id} }); const id = await chrome.tabs.group({ tabIds: tabs.map(t => t.id), createProperties: { windowId: ${windowB.id} } }); await chrome.tabGroups.update(id, { title: '云效', color: 'blue' }); return id; })()`);

  let page;
  const errors = [];
  const openOverview = async () => {
    await evaluate(`chrome.windows.create({ type: 'popup', url: ${JSON.stringify(`chrome-extension://${id}/overview.html?source=${windowA.id}`)}, focused: true, width: 1100, height: 700 })`);
    for (let i = 0; i < 100 && !(page = context.pages().find((p) => p.url().includes('overview.html'))); i++) await sleep(100);
    if (!page) throw new Error('overview page did not open');
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    await page.locator('#count').filter({ hasText: /个标签页/ }).waitFor({ state: 'attached', timeout: 10000 });
    return page;
  };
  const row = (name) => page.locator('.project-item').filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) });
  const card = (tabId) => page.locator(`.tab-open[data-tab-id="${tabId}"]`).locator('..');

  await openOverview();

  // Rendering: cards carry favicons and are reused across refreshes.
  const favicons = await page.evaluate(() => [...document.querySelectorAll('.tab-title .favicon')].map((img) => !img.hidden));
  expect('http cards show a favicon', favicons.length === 4 && favicons.every(Boolean), JSON.stringify(favicons));
  await page.evaluate((tabId) => { document.querySelector(`.card:has(.tab-open[data-tab-id="${tabId}"])`).dataset.probe = 'kept'; }, tabsA[1].id);
  await evaluate(`chrome.tabs.create({ windowId: ${windowA.id}, url: ${JSON.stringify(base + '/a5')}, active: false })`);
  await page.locator('.tab-open[data-tab-id]').nth(5).waitFor();
  expect('unchanged cards are reused after a refresh', (await card(tabsA[1].id).getAttribute('data-probe')) === 'kept');
  expect('large tab counts switch on content-visibility', (await page.evaluate(() => document.body.hasAttribute('data-large'))) === false);

  // Previews persist in IndexedDB keyed by URL and render through object URLs.
  await page.evaluate(async (url) => {
    const { putPreview } = await import(chrome.runtime.getURL('preview-store.js'));
    const canvas = new OffscreenCanvas(320, 200);
    canvas.getContext('2d').fillRect(0, 0, 320, 200);
    await putPreview({ url, image: await canvas.convertToBlob({ type: 'image/webp' }), at: Date.now() });
  }, base + '/a2');
  await page.reload();
  const previewImage = card(tabsA[1].id).locator('.preview img:not(.favicon)');
  await previewImage.waitFor({ state: 'visible', timeout: 10000 });
  const previewSource = await previewImage.getAttribute('src');
  expect('overview shows the stored preview', previewSource?.startsWith('blob:'));
  const neighbourPreview = card(tabsA[2].id).locator('.preview');
  const neighbourImage = neighbourPreview.locator('img:not(.favicon)');
  await neighbourImage.waitFor({ state: 'visible', timeout: 10000 });
  expect('same-site tabs borrow the newest screenshot marked 上次预览',
    (await neighbourImage.getAttribute('src')) === previewSource
    && (await neighbourPreview.getAttribute('data-stale')) === 'true');

  // Context menu: pin from the card menu, then undo.
  const drag = (source, target, { view = page, x = 0.8, y = 0.2 } = {}) => view.evaluate(([from, to, x, y]) => {
    const dataTransfer = new DataTransfer();
    const a = document.querySelector(from); const b = document.querySelector(to);
    a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
    const rect = b.getBoundingClientRect();
    const point = { clientX: rect.left + rect.width * x, clientY: rect.top + rect.height * y };
    b.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, ...point }));
    const destination = b.closest('.card, .panel-window-header') ?? b;
    const before = destination.classList.contains('drop-before');
    const after = destination.classList.contains('drop-after');
    const outline = destination.classList.contains('drop-target');
    const line = getComputedStyle(destination, before ? '::before' : '::after');
    const horizontal = parseFloat(line.width) > parseFloat(line.height);
    b.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, ...point }));
    a.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer }));
    return { before, after, outline, horizontal };
  }, [source, target, x, y]);
  await page.locator(`.tab-open[data-tab-id="${tabsA[2].id}"]`).click({ button: 'right' });
  await page.locator('#card-menu button', { hasText: '固定' }).click();
  await page.locator('#close-toast').filter({ hasText: '已固定 1 个标签页' }).waitFor();
  expect('context menu pins the tab', (await evaluate(`chrome.tabs.get(${tabsA[2].id})`)).pinned === true);
  await page.locator('#undo-close').click();
  await page.waitForFunction((id) => document.querySelector(`.tab-open[data-tab-id="${id}"]`), tabsA[2].id, { timeout: 10000 });
  expect('undo unpins the tab', (await evaluate(`chrome.tabs.get(${tabsA[2].id})`)).pinned === false);
  await page.locator(`.tab-open[data-tab-id="${tabsA[3].id}"]`).click({ button: 'right' });
  await page.keyboard.press('Escape');
  expect('Escape closes the menu without leaving the overview', (await page.locator('#card-menu').isVisible()) === false && page.isClosed() === false);

  // Drag & drop: a tab onto another window, onto a group, with undo each time.
  await drag(`.tab-open[data-tab-id="${tabsA[3].id}"]`, `.window[data-window-id="${windowB.id}"]`);
  await page.locator('#close-toast').filter({ hasText: '已移动 1 个标签页' }).waitFor();
  expect('dragging a card to a window moves the tab', (await evaluate(`chrome.tabs.get(${tabsA[3].id})`)).windowId === windowB.id);
  await page.locator('#undo-close').click();
  await page.waitForTimeout(400);
  expect('undo moves the tab back', (await evaluate(`chrome.tabs.get(${tabsA[3].id})`)).windowId === windowA.id);
  await drag(`.tab-open[data-tab-id="${tabsA[3].id}"]`, `button.native-group[data-group-color="blue"]`);
  await page.locator('#close-toast').filter({ hasText: '加入「云效」' }).waitFor();
  expect('dropping a card on a group joins it', (await evaluate(`chrome.tabs.get(${tabsA[3].id})`)).groupId === groupB);
  await page.locator('#undo-close').click();
  await page.waitForTimeout(400);
  const undoneTab = await evaluate(`chrome.tabs.get(${tabsA[3].id})`);
  expect('undo leaves the group and restores the window', undoneTab.windowId === windowA.id && undoneTab.groupId < 0, JSON.stringify(undoneTab));

  // 1. Save three unpinned tabs as a project with a colour.
  for (const tab of tabsA.slice(1)) await page.locator(`input.tab-select[data-tab-id="${tab.id}"]`).check({ force: true });
  await page.getByRole('button', { name: '保存为项目…' }).click();
  await page.locator('#project-name').fill('项目A');
  await page.locator('#project-color').selectOption('red');
  await page.locator('#save-project-status').filter({ hasText: '将保存 3 个标签页' }).waitFor();
  await page.getByRole('button', { name: '保存项目', exact: true }).click();
  await page.locator('#save-project-dialog').waitFor({ state: 'hidden' });
  const saved = await evaluate(`chrome.storage.local.get(null)`);
  const keyA = Object.keys(saved).find((key) => saved[key]?.name === '项目A');
  expect('save project v2 with colour', saved[keyA]?.version === 2 && saved[keyA]?.color === 'red' && saved[keyA].windows[0].tabs.length === 3);
  const savedGroup = (name) => evaluate(`(async () => { const tree = (await chrome.bookmarks.getTree())[0]; for (const root of tree.children ?? []) for (const folder of root.children ?? []) { if (folder.title === 'Tab groups' || folder.title === '标签组') { const group = (folder.children ?? []).find((c) => c.title === ${JSON.stringify(name)}); if (group) return { parent: root.title, urls: group.children.map((c) => c.url) }; } } return null; })()`);
  const firstFolder = await savedGroup('项目A');
  expect('saving a project writes a Chrome saved group', saved[keyA].bookmarkId && firstFolder && firstFolder.urls.length === 3, JSON.stringify(firstFolder));

  // 2. Open it to a new window: a native group titled like the project.
  await page.getByRole('button', { name: '项目', exact: true }).click();
  await row('项目A').locator('.project-open').waitFor();
  expect('row initially 未打开', (await row('项目A').locator('.project-state').textContent()) === '未打开');
  await row('项目A').locator('.project-open').click();
  await page.waitForEvent('close', { timeout: 15000 });
  const groupA = await evaluate(`chrome.tabGroups.query({ title: '项目A' })`);
  expect('native group created with title + colour', groupA.length === 1 && groupA[0].color === 'red' && groupA[0].collapsed === false, JSON.stringify(groupA));
  const groupTabsA = await evaluate(`chrome.tabs.query({ groupId: ${groupA[0].id} })`);
  expect('group has the 3 project tabs', groupTabsA.length === 3 && groupTabsA.every((t) => !t.pinned));
  expect('new window contains only the group', (await evaluate(`chrome.tabs.query({ windowId: ${groupA[0].windowId} })`)).length === 3);
  const instances = await evaluate(`chrome.storage.session.get('projectInstances')`);
  expect('instance linked in session storage', instances.projectInstances?.[keyA]?.groupId === groupA[0].id);
  expect('original window untouched', (await evaluate(`chrome.tabs.query({ windowId: ${windowA.id} })`)).filter((t) => /\/a\d$/.test(t.url)).length === 5);

  // 3. The list shows 已打开 / 切换到; the group card carries a 项目 marker.
  await openOverview();
  const groupCard = page.locator('button.native-group[data-group-color="red"]');
  expect('group card shows 项目 marker', /项目/.test(await groupCard.getAttribute('title')), await groupCard.getAttribute('title'));
  await page.getByRole('button', { name: '项目', exact: true }).click();
  await row('项目A').locator('.project-open').waitFor();
  expect('row shows 已打开', /已打开/.test(await row('项目A').locator('.project-state').textContent()));
  expect('button says 切换到', (await row('项目A').locator('.project-open-label').textContent()) === '切换到');
  await evaluate(`chrome.tabGroups.update(${groupA[0].id}, { collapsed: true })`);
  await row('项目A').locator('.project-open').click();
  await page.waitForEvent('close', { timeout: 15000 });
  expect('切换到 expands the collapsed group', (await evaluate(`chrome.tabGroups.get(${groupA[0].id})`)).collapsed === false);
  expect('切换到 does not open a second group', (await evaluate(`chrome.tabGroups.query({ title: '项目A' })`)).length === 1);

  // 4. Drift in the live group is reported and can be written back.
  const removedPath = new URL(groupTabsA[0].url).pathname;
  await evaluate(`chrome.tabs.remove(${groupTabsA[0].id})`);
  const extra = await evaluate(`chrome.tabs.create({ windowId: ${groupA[0].windowId}, url: ${JSON.stringify(base + '/extra')}, active: false })`);
  await evaluate(`chrome.tabs.group({ tabIds: [${extra.id}], groupId: ${groupA[0].id} })`);
  await openOverview();
  await page.getByRole('button', { name: '项目', exact: true }).click();
  await row('项目A').locator('.project-update-button').waitFor({ state: 'visible' });
  expect('drift reported', /有 2 处变化/.test(await row('项目A').locator('.project-state').textContent()), await row('项目A').locator('.project-state').textContent());
  expect('wide project rows keep their actions beside the details', await row('项目A').evaluate((item) => {
    const launch = item.querySelector('.project-open').getBoundingClientRect();
    return item.querySelector('.project-update-button').getBoundingClientRect().top < launch.bottom;
  }));
  await row('项目A').locator('.project-update-button').click();
  await page.locator('#restore-project-status').filter({ hasText: '已用当前标签组更新' }).waitFor({ timeout: 10000 });
  await row('项目A').locator('.project-update-button').waitFor({ state: 'hidden' });
  const updated = await evaluate(`chrome.storage.local.get(${JSON.stringify(keyA)})`);
  const paths = updated[keyA].windows[0].tabs.map((t) => new URL(t.url).pathname);
  expect('snapshot rewritten from the live group', paths.length === 3 && paths.includes('/extra') && !paths.includes(removedPath), paths.join(','));
  expect('update keeps name and colour', updated[keyA].name === '项目A' && updated[keyA].color === 'red');
  const updatedFolder = await savedGroup('项目A');
  expect('updating the project rewrites the saved group', updatedFolder?.urls.length === 3 && updatedFolder.urls.some((u) => u.endsWith('/extra')) && !updatedFolder.urls.includes(groupTabsA[0].url), JSON.stringify(updatedFolder));

  // 5. Renaming syncs the live group title.
  await row('项目A').locator('.project-edit-button').click();
  await page.locator('#edit-project-name').fill('项目A2');
  await page.getByRole('button', { name: '保存修改' }).click();
  await page.locator('#edit-project-dialog').waitFor({ state: 'hidden' });
  expect('rename syncs the live group title', (await evaluate(`chrome.tabGroups.get(${groupA[0].id})`)).title === '项目A2');
  expect('rename renames the saved group', (await savedGroup('项目A2'))?.urls.length === 3 && (await savedGroup('项目A')) === null);

  // 6. Saving a whole native group links it immediately.
  await page.locator('#close-projects').click();
  const groupBTabs = await evaluate(`chrome.tabs.query({ groupId: ${groupB} })`);
  await page.locator('button.native-group[data-group-color="blue"]').click();
  for (const t of groupBTabs) await page.locator(`input.tab-select[data-tab-id="${t.id}"]`).check({ force: true });
  await page.getByRole('button', { name: '保存为项目…' }).click();
  await page.locator('#save-project-status').filter({ hasText: '并关联当前标签组' }).waitFor();
  expect('group name and colour prefilled', (await page.locator('#project-name').inputValue()) === '云效' && (await page.locator('#project-color').inputValue()) === 'blue');
  await page.getByRole('button', { name: '保存项目', exact: true }).click();
  await page.locator('#save-project-dialog').waitFor({ state: 'hidden' });
  const keyB = Object.keys(await evaluate(`chrome.storage.local.get(null)`)).find((k) => k.startsWith('project:') && k !== keyA);
  expect('whole-group save links without reopening', (await evaluate(`chrome.storage.session.get('projectInstances')`)).projectInstances?.[keyB]?.groupId === groupB);

  // 6b. Joining a group that belongs to a project updates the project and its saved group.
  const a5 = (await evaluate(`chrome.tabs.query({ windowId: ${windowA.id} })`)).find((t) => t.url.endsWith('/a5'));
  await page.locator('.site-back').click();
  await page.locator('#clear-selection').click();
  await page.locator('button.native-group[data-group-color="blue"]').waitFor();
  await drag(`.tab-open[data-tab-id="${a5.id}"]`, `button.native-group[data-group-color="blue"]`);
  await page.locator('#close-toast').filter({ hasText: '已更新项目「云效」' }).waitFor({ timeout: 10000 });
  const yunxiao = (await evaluate(`chrome.storage.local.get(${JSON.stringify(keyB)})`))[keyB];
  expect('joining a project group updates the project', yunxiao.windows[0].tabs.some((t) => t.url.endsWith('/a5')) && yunxiao.windows[0].tabs.length === 3, JSON.stringify(yunxiao.windows[0].tabs.map((t) => t.url)));
  expect('joining updates the Chrome saved group too', (await savedGroup('云效'))?.urls.some((u) => u.endsWith('/a5')));

  // 7. Closing the group in Chrome unlinks it; the snapshot stays. Moving it keeps the link.
  const groupBNow = await evaluate(`chrome.tabs.query({ groupId: ${groupB} })`);
  await evaluate(`chrome.tabs.remove([${groupBNow.map((t) => t.id).join(',')}])`);
  let afterClose;
  for (let i = 0; i < 50; i++) { afterClose = await evaluate(`chrome.storage.session.get('projectInstances')`); if (afterClose.projectInstances?.[keyB] === undefined) break; await sleep(100); }
  expect('closing the group unlinks the project', afterClose.projectInstances?.[keyB] === undefined && afterClose.projectInstances?.[keyA] !== undefined);
  expect('closing keeps the snapshot and the saved group', (await evaluate(`chrome.storage.local.get(${JSON.stringify(keyB)})`))[keyB]?.name === '云效' && (await savedGroup('云效')) !== null);
  const movedWindow = await evaluate(`chrome.windows.create({ focused: false })`);
  await evaluate(`chrome.tabGroups.move(${groupA[0].id}, { windowId: ${movedWindow.id}, index: -1 })`);
  await page.getByRole('button', { name: '项目', exact: true }).click();
  await page.locator('#close-projects').click();
  expect('moving the group keeps the link and refreshes its window', (await evaluate(`chrome.storage.session.get('projectInstances')`)).projectInstances?.[keyA]?.windowId === movedWindow.id);

  // 8. Deleting a project removes the snapshot and the link only.
  await page.getByRole('button', { name: '项目', exact: true }).click();
  await row('项目A2').locator('.project-edit-button').click();
  await page.getByRole('button', { name: '删除项目…' }).click();
  await page.getByRole('button', { name: '确认删除' }).click();
  await page.locator('#edit-project-dialog').waitFor({ state: 'hidden' });
  const afterDelete = await evaluate(`chrome.storage.session.get('projectInstances')`);
  expect('delete removes the snapshot, the link and the saved group', afterDelete.projectInstances?.[keyA] === undefined
    && (await evaluate(`chrome.tabGroups.get(${groupA[0].id}).then(g => g.title, () => 'gone')`)) === '项目A2'
    && (await savedGroup('项目A2')) === null, JSON.stringify(await savedGroup('项目A2')));

  // 9. Open to the current window with the collapse setting on.
  await evaluate(`chrome.storage.local.set({ projectOpenCollapsed: true })`);
  const projectC = JSON.stringify({ version: 2, name: '项目C', color: 'cyan', createdAt: Date.now(), windows: [{ groups: [], tabs: [
    { url: base + '/c1', title: 'c1', pinned: false, active: true }, { url: base + '/c2', title: 'c2', pinned: true, active: false }, { url: base + '/c3', title: 'c3', pinned: false, active: false }] }] });
  await evaluate(`chrome.storage.local.set({ 'project:cur': ${projectC} })`);
  await page.locator('#close-projects').click();
  await page.close();
  await openOverview();
  expect('collapse setting switch reflects storage', (await page.locator('#project-collapsed').getAttribute('aria-checked')) === 'true');
  await page.getByRole('button', { name: '项目', exact: true }).click();
  await page.locator('#project-current-window').click();
  await row('项目C').locator('.project-open').click();
  await page.waitForEvent('close', { timeout: 15000 });
  const groupC = await evaluate(`chrome.tabGroups.query({ title: '项目C' })`);
  const tabsC = await evaluate(`chrome.tabs.query({ windowId: ${windowA.id} })`);
  const inGroupC = await evaluate(`chrome.tabs.query({ groupId: ${groupC[0].id} })`);
  expect('current-window open puts a collapsed group at the end of window A', groupC.length === 1 && groupC[0].collapsed === true && groupC[0].windowId === windowA.id && groupC[0].color === 'cyan', JSON.stringify(groupC));
  expect('pinned tab stays out of the group', inGroupC.length === 2 && tabsC.filter((t) => t.pinned).length === 2 && inGroupC.every((t) => !t.pinned));
  expect('window A now has 4 + 3 tabs', tabsC.filter((t) => t.url !== 'about:blank').length === 7, String(tabsC.length));

  // 10. After losing the session table, the group is recognised again by title.
  await evaluate(`chrome.storage.session.clear()`);
  await openOverview();
  await sleep(500);
  const reconciled = await evaluate(`chrome.storage.session.get('projectInstances')`);
  expect('reconcile re-links after session loss', Object.values(reconciled.projectInstances ?? {}).some((e) => e.groupId === groupC[0].id), JSON.stringify(reconciled));

  // 11. Quick switcher: list, keyboard switch, open the full overview.
  await page.close();
  const openView = async (url, width, height) => {
    await evaluate(`chrome.windows.create({ type: 'popup', url: ${JSON.stringify(url)}, focused: true, width: ${width}, height: ${height} })`);
    let view; for (let i = 0; i < 100 && !(view = context.pages().find((p) => p.url().startsWith(url.split('?')[0]))); i++) await sleep(100);
    view.on('pageerror', (error) => errors.push(error.message));
    await view.waitForLoadState();
    return view;
  };
  const toolbarSize = (view) => view.locator('.toolbar').evaluate((bar) => {
    const search = bar.querySelector('input');
    const input = search.getBoundingClientRect();
    const actions = bar.querySelector('.actions').getBoundingClientRect();
    return {
      height: bar.offsetHeight, searchWidth: Math.round(input.width),
      fits: bar.scrollWidth <= bar.clientWidth && input.right < actions.left,
      iconsOnly: [...bar.querySelectorAll('button:not([hidden])')].every((button) =>
        button.querySelector('.toolbar-icon[aria-hidden="true"]') && !button.textContent.trim()
        && button.title && button.getAttribute('aria-label')),
    };
  });
  expect('quick switch command registered', (await evaluate(`chrome.commands.getAll()`)).some((c) => c.name === 'open-quick-switch'));
  let quick = await openView(`chrome-extension://${id}/quick.html?source=${windowA.id}`, 680, 520);
  await quick.locator('#quick-list button').first().waitFor();
  const quickToolbar = await toolbarSize(quick);
  expect('quick switch uses the compact toolbar with labeled icons', quickToolbar.fits && quickToolbar.height === 44 && quickToolbar.iconsOnly);
  const quickTotal = await quick.locator('#quick-list button').count();
  const target = (await evaluate(`chrome.tabs.query({ windowId: ${windowA.id} })`)).find((t) => t.url.endsWith('/a3'));
  await quick.locator('#quick-search').fill('a3');
  await quick.waitForTimeout(200);
  expect('quick switcher filters as you type', (await quick.locator('#quick-list button').count()) === 1 && quickTotal > 1, `${quickTotal} -> ${await quick.locator('#quick-list button').count()}`);
  await quick.locator('#quick-search').fill('');
  await quick.locator(`#quick-list button[data-tab-id="${tabsA[1].id}"]`).hover();
  await quick.locator('#quick-preview img').waitFor({ state: 'visible', timeout: 5000 });
  expect('hovering a row shows its screenshot in the side pane', (await quick.locator('#quick-preview img').getAttribute('src')).startsWith('blob:')
    && /a2/.test(await quick.locator('#quick-preview .t').textContent()), await quick.locator('#quick-preview .t').textContent());
  const quickSelectedTitle = quick.locator('#quick-list button[aria-selected="true"] .quick-title');
  const quickPreviewTitle = quick.locator('#quick-preview .t');
  const selectedTitle = await quickSelectedTitle.textContent();
  await evaluate('chrome.storage.local.set({ hoverPreview: false })');
  await quickPreviewTitle.filter({ hasText: selectedTitle }).waitFor();
  await quick.locator('#quick-search').hover();
  await quick.locator('#quick-list button[aria-selected="false"]').first().hover();
  await quick.waitForTimeout(450);
  expect('disabling hover keeps the quick preview on the selection', (await quickPreviewTitle.textContent()) === selectedTitle);
  await quick.keyboard.press('ArrowDown');
  const nextTitle = await quickSelectedTitle.textContent();
  await quickPreviewTitle.filter({ hasText: nextTitle }).waitFor();
  expect('arrows still update the quick preview with hover disabled', nextTitle !== selectedTitle);
  await evaluate('chrome.storage.local.remove("hoverPreview")');
  await quick.locator('#quick-search').fill('a3');
  await quick.waitForTimeout(300);
  expect('keyboard selection without a screenshot shows a placeholder', await quick.locator('.quick-preview-placeholder').isVisible()
    && /a3/.test(await quick.locator('#quick-preview .t').textContent()));
  const closeQuickAfter = (action) => Promise.all([
    quick.waitForEvent('close', { timeout: 10000 }),
    action().catch((error) => { if (!quick.isClosed()) throw error; }),
  ]);
  await closeQuickAfter(() => quick.keyboard.press('Enter'));
  const switched = await evaluate(`chrome.tabs.query({ windowId: ${windowA.id}, active: true })`);
  expect('Enter switches to the tab and closes the switcher', switched[0]?.id === target.id);
  quick = await openView(`chrome-extension://${id}/quick.html?source=${windowA.id}`, 680, 520);
  await closeQuickAfter(() => quick.locator('#quick-overview').click());
  let overview;
  for (let i = 0; i < 100 && !(overview = context.pages().find((p) => p.url().includes('overview.html'))); i++) await sleep(100);
  await overview.locator('#count').filter({ hasText: /个标签页/ }).waitFor({ state: 'attached' });
  expect('总览 button opens the full overview', Boolean(overview));
  const fullToolbar = await toolbarSize(overview);
  expect('full overview shares the compact icon toolbar and shows counts outside it',
    fullToolbar.height === quickToolbar.height && fullToolbar.iconsOnly && await overview.locator('.toolbar #count').count() === 0);
  await overview.close();

  // 12. Side-panel mode: direct overview entry, narrow layout, and switching keeps the panel open.
  const panel = await openView(`chrome-extension://${id}/overview.html?panel=1&source=${windowA.id}`, 380, 760);
  await panel.locator('#count').filter({ hasText: /个标签页/ }).waitFor({ state: 'attached' });
  await panel.setViewportSize({ width: 300, height: 760 });
  const narrowToolbar = await toolbarSize(panel);
  expect('the 300px side panel fits its actions on one row with room to search',
    narrowToolbar.fits && narrowToolbar.iconsOnly && narrowToolbar.height === quickToolbar.height
    && narrowToolbar.searchWidth >= 100, JSON.stringify(narrowToolbar));
  const panelOverviewButton = panel.getByRole('button', { name: '打开完整总览' });
  const [panelOverview] = await Promise.all([context.waitForEvent('page'), panelOverviewButton.click()]);
  const overviewURL = `chrome-extension://${id}/overview.html?source=`;
  await panelOverview.waitForURL(overviewURL + windowA.id);
  await panelOverview.locator(`.window[data-window-id="${windowA.id}"]`).waitFor();
  expect('the side panel opens a separate full overview for its own window', !panel.isClosed()
    && await panelOverview.getByRole('button', { name: '打开完整总览' }).isHidden());
  await evaluate(`chrome.runtime.sendMessage({ type: 'overview-source', windowId: ${movedWindow.id} })`);
  await panelOverview.waitForURL(overviewURL + movedWindow.id);
  await panelOverviewButton.click();
  await panelOverview.waitForURL(overviewURL + windowA.id);
  expect('opening again reuses the overview and leaves the panel source in place',
    new URL(panel.url()).searchParams.get('source') === String(windowA.id)
    && context.pages().filter((view) => view.url().startsWith(overviewURL)).length === 1);
  await panelOverview.close();
  await panel.setViewportSize({ width: 380, height: 760 });
  const panelWindow = (windowId) => panel.locator(`.window[data-window-id="${windowId}"]`);
  const currentPanelWindow = panelWindow(windowA.id);
  const otherPanelWindow = panelWindow(movedWindow.id);
  const windowToggle = (windowId) => panelWindow(windowId).locator('.panel-window-toggle');
  const locate = panel.getByRole('button', { name: '定位当前页' });
  const panelTab = (tabId) => panel.locator(`.tab-open[data-tab-id="${tabId}"]`);
  expect('the side panel opens only its current window by default',
    await panel.locator('.window').first().getAttribute('data-window-id') === String(windowA.id)
    && await windowToggle(windowA.id).getAttribute('aria-expanded') === 'true'
    && await panel.locator('.panel-window-toggle[aria-expanded="true"]').count() === 1
    && await otherPanelWindow.locator('.panel-window-tabs').isHidden());
  const pinnedSection = currentPanelWindow.locator('.panel-window-tabs > .panel-pinned-tabs');
  expect('pinned tabs have their own first section', await pinnedSection.locator('.tab-open').count() === 2
    && await pinnedSection.evaluate((section) => section === section.parentElement.firstElementChild));
  await panel.locator('#search').fill('/extra');
  await panelTab(extra.id).waitFor();
  expect('search includes tabs in collapsed windows and shows their window', /窗口 \d+/.test(await panelTab(extra.id).locator('.hostname').textContent()));
  await panel.locator('#search').fill('');
  expect('clearing search restores the collapsed windows', await windowToggle(movedWindow.id).getAttribute('aria-expanded') === 'false');
  const screenshotCard = panel.locator(`.tab-open[data-tab-id="${tabsA[1].id}"]`);
  const compactFavicon = screenshotCard.locator('.favicon');
  const compactThumbnail = screenshotCard.locator('.preview img[src^="blob:"]');
  const showCards = panel.getByRole('button', { name: '切换到卡片视图' });
  const showList = panel.getByRole('button', { name: '切换到列表视图' });
  await showCards.waitFor();
  await compactFavicon.waitFor();
  await compactThumbnail.waitFor({ state: 'attached' });
  const listHeight = (await screenshotCard.boundingBox()).height;
  expect('the side panel defaults to compact rows with favicons', listHeight >= 34 && listHeight <= 38
    && await compactFavicon.isVisible() && await compactThumbnail.isHidden(), String(listHeight));
  expect('the active row is marked in the compact list', await panel.locator(`.tab-open[data-tab-id="${target.id}"]`).getAttribute('aria-current') === 'true');
  await screenshotCard.hover();
  await panel.locator('#panel-preview img').waitFor({ state: 'visible', timeout: 5000 });
  expect('compact rows can still show screenshots on hover', (await panel.locator('#panel-preview img').getAttribute('src')).startsWith('blob:'));
  await showCards.click();
  await showList.waitFor();
  await compactThumbnail.waitFor();
  expect('the layout icon updates to show the available list view', await showList.getAttribute('data-icon') === 'list');
  expect('switching to cards restores the in-row thumbnails', (await screenshotCard.boundingBox()).height > listHeight * 2);
  await screenshotCard.hover();
  await panel.locator('#panel-preview img').waitFor({ state: 'visible', timeout: 5000 });
  expect('hovering a card in the panel shows its screenshot', (await panel.locator('#panel-preview img').getAttribute('src')).startsWith('blob:'));
  await panel.mouse.move(2, panel.viewportSize().height - 2);
  await panel.locator('#panel-preview').waitFor({ state: 'hidden', timeout: 5000 });
  expect('leaving the list hides the preview', (await panel.locator('#panel-preview').isHidden()));

  // A stationary pointer must keep its card and preview at either end of the list.
  await panel.setViewportSize({ width: 380, height: 520 });
  await panel.locator('#search').fill(base);
  const searchCards = panel.locator('.search-results .tab-open');
  await searchCards.nth(1).waitFor();
  await panel.evaluate(() => {
    const preview = document.querySelector('#panel-preview');
    window.previewVisibilityChanges = [];
    new MutationObserver(() => window.previewVisibilityChanges.push(!preview.hidden))
      .observe(preview, { attributes: true, attributeFilter: ['hidden'] });
  });
  for (const [position, tabCard] of [['first', searchCards.first()], ['second', searchCards.nth(1)], ['last', searchCards.last()]]) {
    await panel.mouse.move(2, 4);
    await tabCard.scrollIntoViewIfNeeded();
    await panel.evaluate(() => { window.previewVisibilityChanges.length = 0; });
    const before = await tabCard.boundingBox();
    await tabCard.hover();
    await panel.waitForTimeout(1050);
    const after = await tabCard.boundingBox();
    const preview = await panel.locator('#panel-preview').boundingBox();
    const visibilityChanges = await panel.evaluate(() => window.previewVisibilityChanges);
    expect(`the ${position} card's preview opens once without shifting the list`,
      JSON.stringify(visibilityChanges) === '[true]' && before.y === after.y, JSON.stringify(visibilityChanges));
    expect(`the ${position} card's screenshot is visible beside its row`,
      preview && preview.y >= 0 && preview.y + preview.height <= panel.viewportSize().height
      && (preview.y >= after.y + after.height || preview.y + preview.height <= after.y)
      && await panel.locator('#panel-preview img').isVisible()
      && await panel.locator('#panel-preview .t').textContent() === await tabCard.getAttribute('title'));
  }
  expect('the last card is reached by scrolling', await panel.evaluate(() => window.scrollY > 0));
  await panel.locator('#search').fill('');

  const hoverSwitch = panel.getByRole('switch', { name: '悬停缩略图' });
  await panel.getByRole('button', { name: '设置' }).click();
  expect('hover previews are enabled by default', (await hoverSwitch.getAttribute('aria-checked')) === 'true');
  await hoverSwitch.click();
  await panel.locator('#hover-preview[aria-checked="false"]').waitFor();
  await panel.reload();
  await showList.waitFor();
  await compactThumbnail.waitFor();
  expect('the card layout persists after reopening the panel', await compactThumbnail.isVisible());
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.locator('#hover-preview[aria-checked="false"]:enabled').waitFor();
  await panel.getByRole('button', { name: '关闭设置' }).click();
  await screenshotCard.hover();
  await screenshotCard.locator('.preview img[src^="blob:"]').waitFor();
  await panel.waitForTimeout(450);
  expect('the disabled setting persists and keeps card thumbnails visible', await panel.locator('#panel-preview').isHidden());
  await panel.getByRole('button', { name: '设置' }).click();
  await hoverSwitch.click();
  await panel.locator('#hover-preview[aria-checked="true"]').waitFor();
  await panel.getByRole('button', { name: '关闭设置' }).click();
  await screenshotCard.hover();
  await panel.locator('#panel-preview img').waitFor({ state: 'visible' });

  const panelCard = panel.locator('.tab-open').nth(1);
  await panelCard.click();
  await panel.waitForTimeout(500);
  expect('panel stays open after switching tabs', panel.isClosed() === false);
  await panel.keyboard.press('Escape');
  await panel.waitForTimeout(300);
  expect('Escape does not close the panel', panel.isClosed() === false);
  await panel.setViewportSize({ width: 380, height: 760 });
  await panel.waitForTimeout(300);
  expect('narrow panel lays cards out in one column', (await panel.evaluate(() => getComputedStyle(document.querySelector('.grid')).gridTemplateColumns.split(' ').length)) === 1, await panel.evaluate(() => getComputedStyle(document.querySelector('.grid')).gridTemplateColumns));
  await panel.screenshot({ path: '/tmp/to-e2e/panel.png' });
  await panel.setViewportSize({ width: 300, height: 760 });
  await panel.waitForTimeout(300);
  await panel.screenshot({ path: '/tmp/to-e2e/panel-300.png' });

  // Each group expands in place and keeps its disclosure state across a layout switch or search.
  const groupHeader = (groupId) => panel.locator(`button.native-group[data-item-key="group:${groupId}"]`);
  const groupMembers = (groupId) => panel.locator(`.panel-group:has(> button[data-item-key="group:${groupId}"]) .panel-group-tabs`);
  const projectGroup = groupHeader(groupC[0].id);
  const secondGroup = groupHeader(groupA[0].id);
  await projectGroup.click();
  await groupMembers(groupC[0].id).locator('.tab-open').nth(1).waitFor();
  expect('a native group expands in place without changing the Chrome group', await screenshotCard.isVisible()
    && await projectGroup.getAttribute('aria-expanded') === 'true'
    && (await evaluate(`chrome.tabGroups.get(${groupC[0].id})`)).collapsed === true);
  await windowToggle(movedWindow.id).click();
  await secondGroup.click();
  expect('two groups can be open at the same time', await groupMembers(groupC[0].id).isVisible() && await groupMembers(groupA[0].id).isVisible());
  await showList.click();
  await showCards.waitFor();
  await panel.locator('#search').fill('c1');
  await panel.locator('.search-results .tab-open').first().waitFor();
  await panel.locator('#search').fill('');
  expect('expanded groups survive layout changes and searching', await projectGroup.getAttribute('aria-expanded') === 'true'
    && await secondGroup.getAttribute('aria-expanded') === 'true');
  await projectGroup.press('Space');
  expect('keyboard disclosure restores focus to the collapsed group header', await groupMembers(groupC[0].id).isHidden()
    && await projectGroup.evaluate((button) => button === document.activeElement));
  const nativeTab = inGroupC[0];
  await evaluate(`chrome.tabs.update(${nativeTab.id}, { active: true })`);
  await projectGroup.and(panel.locator('[aria-label*="含当前页"]')).waitFor();
  await windowToggle(windowA.id).click();
  await locate.click();
  expect('locating the current tab opens its collapsed window and native group', await groupMembers(groupC[0].id).isVisible()
    && await windowToggle(windowA.id).getAttribute('aria-expanded') === 'true'
    && await panelTab(nativeTab.id).evaluate((button) => button === document.activeElement)
    && await panel.locator('.tab-open[aria-current="true"]').count() === 1);

  const groupSites = panel.getByRole('switch', { name: '按网站分组' });
  await panel.getByRole('button', { name: '设置' }).click();
  await groupSites.click();
  await panel.getByRole('button', { name: '关闭设置' }).click();
  const siteGroup = panel.locator(`.window[data-window-id="${windowA.id}"] .panel-group:has(> .site-group)`);
  await evaluate(`chrome.tabs.update(${tabsA[1].id}, { active: true })`);
  await siteGroup.locator('.site-group[aria-label*="含当前页"]').waitFor();
  await locate.click();
  expect('locating also expands a website group and keeps its pinned tabs separate', await siteGroup.locator('.panel-group-tabs .tab-open').count() > 1
    && await siteGroup.locator(`.tab-open[data-tab-id="${tabsA[0].id}"]`).count() === 0
    && await pinnedSection.locator(`.tab-open[data-tab-id="${tabsA[0].id}"]`).isVisible()
    && await projectGroup.isVisible());
  await panel.getByRole('button', { name: '设置' }).click();
  await groupSites.click();
  await panel.getByRole('button', { name: '关闭设置' }).click();
  await evaluate(`chrome.tabs.update(${tabsA[1].id}, { pinned: true })`);
  await pinnedSection.locator(`.tab-open[data-tab-id="${tabsA[1].id}"]`).waitFor();
  await evaluate(`chrome.tabs.update(${tabsA[1].id}, { pinned: false })`);
  await pinnedSection.locator(`.tab-open[data-tab-id="${tabsA[1].id}"]`).waitFor({ state: 'detached' });
  expect('pinning changes take effect in the open panel', await panelTab(tabsA[1].id).isVisible());

  await panel.setViewportSize({ width: 300, height: 360 });
  const scrollBeforeSwitch = await panel.evaluate(() => {
    window.scrollTo(0, 140);
    return window.scrollY;
  });
  await evaluate(`chrome.tabs.update(${tabsA[0].id}, { active: true })`);
  await panelTab(tabsA[0].id).and(panel.locator('[aria-current="true"]')).waitFor();
  expect('activating a tab preserves the panel scroll position', scrollBeforeSwitch > 0
    && await panel.evaluate(() => window.scrollY) === scrollBeforeSwitch);
  await locate.click();
  expect('the locate control reaches the current row from a scrolled panel', await panelTab(tabsA[0].id).evaluate((button) =>
    button === document.activeElement && button.getBoundingClientRect().top >= document.querySelector('.panel-current-window .panel-window-header').getBoundingClientRect().bottom));
  await panel.setViewportSize({ width: 300, height: 760 });

  // Verify the marker direction and the order in Chrome, including a multiple selection and undo.
  const dragWindow = await evaluate(`chrome.windows.create({ url: ${JSON.stringify(Array.from({ length: 6 }, (_, i) => base + '/panel-' + i))}, focused: false })`);
  const dragIds = (await evaluate(`chrome.tabs.query({ windowId: ${dragWindow.id} })`)).map(({ id }) => id);
  const tabRow = (index) => `.tab-open[data-tab-id="${dragIds[index]}"]`;
  const panelOrder = async () => (await evaluate(`chrome.tabs.query({ windowId: ${dragWindow.id} })`)).map(({ id }) => dragIds.indexOf(id)).join(',');
  const undoDrag = async () => {
    await panel.locator('#undo-close').click();
    await panel.locator('#close-toast').filter({ hasText: '已撤销' }).waitFor();
  };
  const collapsedHeader = `.window[data-window-id="${dragWindow.id}"] .panel-window-toggle[aria-expanded="false"]`;
  await panel.locator(collapsedHeader).waitFor();
  const windowFeedback = await drag(`.tab-open[data-tab-id="${tabsA[3].id}"]`, collapsedHeader, { view: panel });
  await panel.locator('#close-toast').filter({ hasText: '已移动 1 个标签页' }).waitFor();
  expect('the collapsed header highlights and receives the dragged tab', windowFeedback.outline
    && (await evaluate(`chrome.tabs.get(${tabsA[3].id})`)).windowId === dragWindow.id
    && await windowToggle(dragWindow.id).getAttribute('aria-expanded') === 'false');
  await undoDrag();
  expect('moving to a collapsed window can be undone', (await evaluate(`chrome.tabs.get(${tabsA[3].id})`)).windowId === windowA.id);
  await windowToggle(dragWindow.id).click();
  await panel.locator(tabRow(5)).waitFor();
  const upper = await drag(tabRow(1), tabRow(4), { view: panel, x: 0.8, y: 0.2 });
  await panel.locator('#close-toast').filter({ hasText: '已移动 1 个标签页' }).waitFor();
  expect('the upper half indicates and inserts before its row', upper.before && !upper.after && upper.horizontal
    && await panelOrder() === '0,2,3,1,4,5');
  await undoDrag();
  const lower = await drag(tabRow(4), tabRow(1), { view: panel, x: 0.2, y: 0.8 });
  await panel.locator('#close-toast').filter({ hasText: '已移动 1 个标签页' }).waitFor();
  expect('the lower half indicates and inserts after its row', lower.after && !lower.before && lower.horizontal
    && await panelOrder() === '0,1,4,2,3,5');
  // Keep the previous sidebar order while Chrome completes the undo.
  const dragWindowRows = panelWindow(dragWindow.id).locator('.tab-open');
  await dragWindowRows.nth(2).and(panel.locator(tabRow(4))).waitFor();
  await panel.evaluate(async (windowId) => {
    const getAll = chrome.windows.getAll;
    const { tabs } = await chrome.windows.get(windowId, { populate: true });
    chrome.windows.getAll = async (...args) => (await getAll(...args)).map((win) =>
      win.id === windowId && win.tabs ? { ...win, tabs } : win);
    window.resumeWindowReads = () => { chrome.windows.getAll = getAll; };
  }, dragWindow.id);
  await undoDrag();
  for (const index of [2, 4]) {
    const checkbox = panel.locator(`.tab-select[data-tab-id="${dragIds[index]}"]`);
    await checkbox.press('Space');
    await checkbox.and(panel.locator(':checked')).waitFor();
  }
  await drag(tabRow(2), tabRow(1), { view: panel });
  await panel.locator('#close-toast').filter({ hasText: '已移动 2 个标签页' }).waitFor();
  const movedOrder = await panelOrder();
  expect('multiple rows move together in their original relative order', movedOrder === '0,2,4,1,3,5', movedOrder);
  await panel.evaluate(() => window.resumeWindowReads());
  await undoDrag();
  expect('undo puts the selected rows back in their original positions', await panelOrder() === '0,1,2,3,4,5', await panelOrder());
  await panel.locator('#clear-selection').click();

  const dropGroup = await evaluate(`chrome.tabs.group({ tabIds: [${dragIds[4]}, ${dragIds[5]}], createProperties: { windowId: ${dragWindow.id} } })`);
  const dropGroupRow = `button.native-group[data-item-key="group:${dropGroup}"]`;
  await panel.locator(dropGroupRow).waitFor();
  const groupFeedback = await drag(tabRow(3), dropGroupRow, { view: panel });
  await panel.locator('#close-toast').filter({ hasText: '加入' }).waitFor();
  expect('dropping onto a native group highlights it and joins the tab', groupFeedback.outline && !groupFeedback.before
    && (await evaluate(`chrome.tabs.get(${dragIds[3]})`)).groupId === dropGroup);
  expect('the compact layout fits a 300px panel', await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await panel.screenshot({ path: '/tmp/to-e2e/panel-list-300.png' });

  // A live project with changes shows all four actions in the narrow panel.
  const changedTab = await evaluate(`chrome.tabs.create({ windowId: ${windowA.id}, url: ${JSON.stringify(base + '/project-change')}, active: false })`);
  await evaluate(`chrome.tabs.group({ tabIds: [${changedTab.id}], groupId: ${groupC[0].id} })`);
  await panel.getByRole('button', { name: '项目', exact: true }).click();
  const narrowProject = panel.locator('.project-item').filter({ hasText: '项目C' });
  await narrowProject.locator('.project-update-button').waitFor();
  const projectLayout = await narrowProject.evaluate((item) => {
    const card = item.getBoundingClientRect();
    const launch = item.querySelector('.project-open').getBoundingClientRect();
    const meta = item.querySelector('.project-item-meta').getBoundingClientRect();
    const actions = [...item.querySelectorAll('.control-button')].map((button) => button.getBoundingClientRect());
    return {
      detailsWidth: Math.round(meta.width),
      stacked: actions.length === 3 && actions.every((button) => button.top >= launch.bottom
        && button.left >= card.left && button.right <= card.right),
    };
  });
  expect('narrow project rows give the details room and stack the actions below', projectLayout.stacked
    && projectLayout.detailsWidth >= 130, JSON.stringify(projectLayout));
  await panel.screenshot({ path: '/tmp/to-e2e/projects-panel-300.png' });
  await narrowProject.getByRole('button', { name: '预览项目 项目C' }).click();
  await panel.locator('#project-preview-title').filter({ hasText: '项目C' }).waitFor();
  expect('the project preview and its update action remain available in the panel', await panel.locator('#update-project').isVisible());
  await panel.close();

  expect('no page errors', errors.length === 0, errors.join(' | ').slice(0, 600));
}

main().catch((error) => {
  console.error('E2E crashed:', error);
  process.exitCode = 2;
}).finally(() => {
  const failed = results.filter((r) => r.failed).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  if (failed) process.exitCode ||= 1;
});
