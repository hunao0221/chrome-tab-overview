const instancesKey = 'projectInstances';

export async function readInstances() {
  return (await chrome.storage.session.get({ [instancesKey]: {} }))[instancesKey] ?? {};
}

async function writeInstances(instances) {
  await chrome.storage.session.set({ [instancesKey]: instances });
}

export async function linkProjectGroup(projectKey, groupId, windowId) {
  const instances = await readInstances();
  instances[projectKey] = { groupId, windowId, openedAt: Date.now() };
  await writeInstances(instances);
}

export async function unlinkProjectGroup(projectKey) {
  const instances = await readInstances();
  if (!instances[projectKey]) return;
  delete instances[projectKey];
  await writeInstances(instances);
}

export async function handleGroupRemoved(groupId) {
  const instances = await readInstances();
  const key = Object.keys(instances).find((key) => instances[key].groupId === groupId);
  if (!key) return;
  delete instances[key];
  await writeInstances(instances);
}

export async function liveProjectGroup(projectKey) {
  const entry = (await readInstances())[projectKey];
  if (!entry) return undefined;
  const group = await chrome.tabGroups.get(entry.groupId).catch(() => null);
  if (!group) {
    await unlinkProjectGroup(projectKey);
    return undefined;
  }
  if (group.windowId !== entry.windowId) void linkProjectGroup(projectKey, group.id, group.windowId).catch(console.warn);
  return { group, tabs: await chrome.tabs.query({ groupId: group.id }) };
}

export function projectChanges(project, tabs) {
  const saved = new Set(project.windows.flatMap((window) => window.tabs.map((tab) => tab.url)));
  const live = new Set(tabs.map((tab) => tab.url));
  return [...live].filter((url) => !saved.has(url)).length + [...saved].filter((url) => !live.has(url)).length;
}

// Group IDs are only valid within a browser session, so re-link restored groups by title and URL overlap.
export async function reconcileProjectInstances(projects) {
  const groups = await chrome.tabGroups.query({}).catch(() => []);
  if (!groups.length) return;
  const instances = await readInstances();
  const linked = new Set(Object.values(instances).map((entry) => entry.groupId));
  let changed = false;
  for (const project of projects) {
    if (instances[project.key]) continue;
    const saved = new Set(project.windows.flatMap((window) => window.tabs.map((tab) => tab.url)));
    let best;
    for (const group of groups) {
      if (linked.has(group.id) || group.title?.trim() !== project.name.trim()) continue;
      const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
      const overlap = tabs.filter((tab) => saved.has(tab.url)).length;
      if (!overlap) continue;
      const ratio = overlap / tabs.length;
      const score = ratio + (project.color && group.color === project.color ? 0.1 : 0);
      if (!best || score > best.score) best = { group, score, ratio };
    }
    if (best && best.ratio >= 0.5) {
      instances[project.key] = { groupId: best.group.id, windowId: best.group.windowId, openedAt: Date.now() };
      linked.add(best.group.id);
      changed = true;
    }
  }
  if (changed) await writeInstances(instances);
}
