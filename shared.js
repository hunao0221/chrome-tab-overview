export const overviewUrl = chrome.runtime.getURL('overview.html');
export const websiteAccess = { origins: ['<all_urls>'] };
export const autoPreviewKey = 'autoPreview';
export const passivePreviewSetting = 'while-visible';
export const previewKey = (tabId) => `preview:${tabId}`;
export const recentTabsKey = 'recentTabs';

export function canPreview(tab) {
  return !tab.incognito && /^https?:\/\//.test(tab.url ?? '');
}

export function previewMatches(url, capturedUrl) {
  if (!capturedUrl) return false;
  if (url === capturedUrl) return true;
  try {
    const { origin } = new URL(url);
    return origin !== 'null' && origin === new URL(capturedUrl).origin;
  } catch {
    return false;
  }
}

export function browserWindows() {
  return chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
}
