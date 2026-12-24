// 网课加速神器 - 后台服务（仅做默认初始化）
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['rate', 'locked'], (s) => {
    if (typeof s.rate !== 'number') chrome.storage.local.set({ rate: 1, locked: true });
  });
});
