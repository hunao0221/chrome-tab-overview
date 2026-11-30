export const overviewUrl = chrome.runtime.getURL('overview.html');
export const quickUrl = chrome.runtime.getURL('quick.html');
export const websiteAccess = { origins: ['<all_urls>'] };
export const autoPreviewKey = 'autoPreview';
export const hoverPreviewKey = 'hoverPreview';
export const passivePreviewSetting = 'while-visible';
export const recentTabsKey = 'recentTabs';
export const projectCollapsedKey = 'projectOpenCollapsed';
export const groupColors = { blue: '蓝色', grey: '灰色', red: '红色', yellow: '黄色', green: '绿色', pink: '粉色', purple: '紫色', cyan: '青色', orange: '橙色' };

export function canPreview(tab) {
  return !tab.incognito && /^https?:\/\//.test(tab.url ?? '');
}

export function browserWindows() {
  return chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
}

export async function withTimeout(request, milliseconds) {
  let timer;
  try {
    return await Promise.race([request, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Chrome API request timed out')), milliseconds);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
