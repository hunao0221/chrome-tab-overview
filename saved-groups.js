// Chrome's "saved tab groups" are bookmark folders under a dedicated folder, so projects can be
// written there and show up in Chrome's own UI. The folder's title is localized in some builds.
const folderTitles = new Set(['Tab groups', '标签组', '标签页分组', '标签页组']);

export async function findSavedGroupsFolder() {
  if (!chrome.bookmarks) return undefined;
  const [root] = await chrome.bookmarks.getTree();
  const roots = root.children ?? [];
  const existing = roots.flatMap((node) => node.children ?? [])
    .find((node) => !node.url && folderTitles.has(node.title.trim()));
  if (existing) return existing;
  const parent = roots.find((node) => node.folderType === 'other') ?? roots[1] ?? roots[0];
  if (!parent) return undefined;
  return chrome.bookmarks.create({ parentId: parent.id, title: 'Tab groups' });
}

export async function upsertSavedGroup(project, tabs) {
  if (!chrome.bookmarks) return undefined;
  const folder = await findSavedGroupsFolder().catch(() => undefined);
  if (!folder) return undefined;
  if (project.bookmarkId) await chrome.bookmarks.removeTree(project.bookmarkId).catch(() => {});
  const created = await chrome.bookmarks.create({ parentId: folder.id, title: project.name });
  for (const tab of tabs) {
    await chrome.bookmarks.create({ parentId: created.id, title: tab.title || tab.url, url: tab.url }).catch(() => {});
  }
  return created.id;
}

export async function deleteSavedGroup(project) {
  if (chrome.bookmarks && project.bookmarkId) await chrome.bookmarks.removeTree(project.bookmarkId).catch(() => {});
}
