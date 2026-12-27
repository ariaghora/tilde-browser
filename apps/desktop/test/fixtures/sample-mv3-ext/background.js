// MV3 service worker exercising Chrome Extension APIs bridged by Tilde:
// chrome.extension.isAllowedFileSchemeAccess, chrome.tabs.query, chrome.tabs.sendMessage,
// chrome.commands.getAll, chrome.storage.local, and chrome.runtime.onMessage.

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'collect-data') {
    (async () => {
      try {
        const [isAllowedFileSchemeAccess, commands, activeTabs, stored] = await Promise.all([
          new Promise((resolve) => {
            if (chrome.extension && typeof chrome.extension.isAllowedFileSchemeAccess === 'function') {
              chrome.extension.isAllowedFileSchemeAccess(resolve);
            } else {
              resolve(false);
            }
          }),
          new Promise((resolve) => {
            if (chrome.commands && typeof chrome.commands.getAll === 'function') {
              chrome.commands.getAll(resolve);
            } else {
              resolve([]);
            }
          }),
          chrome.tabs.query({
            active: true,
            lastFocusedWindow: true,
            windowType: 'normal',
          }),
          chrome.storage.local.get({ themeEnabled: false }),
        ]);

        sendResponse({
          ok: true,
          isAllowedFileSchemeAccess: Boolean(isAllowedFileSchemeAccess),
          commands: Array.isArray(commands) ? commands : [],
          activeTab: Array.isArray(activeTabs) && activeTabs.length > 0 ? activeTabs[0] : null,
          themeEnabled: Boolean(stored && stored.themeEnabled),
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'toggle-theme') {
    (async () => {
      try {
        const enabled = Boolean(message.enabled);
        let tabId = typeof message.tabId === 'number' ? message.tabId : null;
        if (tabId === null) {
          const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          tabId = activeTabs[0] ? activeTabs[0].id : null;
        }
        await chrome.storage.local.set({ themeEnabled: enabled });
        if (tabId === null) {
          sendResponse({ ok: false, error: 'No active tab' });
          return;
        }
        const ack = await chrome.tabs.sendMessage(tabId, {
          type: 'apply-theme',
          enabled,
        });
        sendResponse({ ok: true, enabled, tabId, ack });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  return false;
});
