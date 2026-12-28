(async () => {
  // Expose direct runtime messaging hook for silent Electron E2E tests.
  window.__tildeExtSendMessage = (message) => chrome.runtime.sendMessage(message);
  window.__tildeExtOpenOptionsPage = () => chrome.runtime.openOptionsPage();
  window.__tildeExtQueryTabs = (queryInfo) => chrome.tabs.query(queryInfo || {});

  const nameEl = document.getElementById('ext-name');
  const versionEl = document.getElementById('ext-version');
  const statusEl = document.getElementById('ext-status');
  const activeUrlEl = document.getElementById('ext-active-url');
  const toggleBtn = document.getElementById('ext-toggle-theme');
  let activeTabId = null;
  let themeEnabled = false;

  try {
    const manifest =
      typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getManifest === 'function'
        ? chrome.runtime.getManifest()
        : null;
    if (manifest) {
      if (nameEl) nameEl.textContent = manifest.name;
      if (versionEl) versionEl.textContent = `Version: ${manifest.version}`;
      if (statusEl) statusEl.textContent = 'ready';
      document.documentElement.dataset.tildeExtPopupVersion = manifest.version;
    } else if (statusEl) {
      statusEl.textContent = 'no-runtime';
    }
    document.documentElement.dataset.tildeExtPopupReady = '1';

    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      const [data, fonts, windows] = await Promise.all([
        chrome.runtime.sendMessage({ type: 'collect-data' }),
        new Promise((resolve) => {
          if (chrome.fontSettings && typeof chrome.fontSettings.getFontList === 'function') {
            chrome.fontSettings.getFontList(resolve);
          } else {
            resolve([]);
          }
        }),
        chrome.windows && typeof chrome.windows.getAll === 'function'
          ? chrome.windows.getAll({ populate: true })
          : Promise.resolve([]),
      ]);

      if (data && data.ok) {
        activeTabId = data.activeTab ? data.activeTab.id : null;
        themeEnabled = Boolean(data.themeEnabled);
        if (activeUrlEl) {
          activeUrlEl.textContent = data.activeTab ? data.activeTab.url : 'none';
        }
        if (statusEl) statusEl.textContent = 'ready';
        document.documentElement.dataset.tildeExtBridgeReady = '1';
        document.documentElement.dataset.tildeExtActiveTabUrl = data.activeTab ? data.activeTab.url : '';
        document.documentElement.dataset.tildeExtActiveTabId = activeTabId !== null ? String(activeTabId) : '';
        document.documentElement.dataset.tildeExtFileAccess = String(Boolean(data.isAllowedFileSchemeAccess));
        document.documentElement.dataset.tildeExtCommandCount = String(Array.isArray(data.commands) ? data.commands.length : 0);
        document.documentElement.dataset.tildeExtFontCount = String(Array.isArray(fonts) ? fonts.length : 0);
        document.documentElement.dataset.tildeExtWindowCount = String(Array.isArray(windows) ? windows.length : 0);
      } else if (statusEl) {
        statusEl.textContent = `bridge-error: ${data ? data.error : 'no-response'}`;
      }
    }

    if (toggleBtn) {
      toggleBtn.addEventListener('click', async () => {
        themeEnabled = !themeEnabled;
        const res = await chrome.runtime.sendMessage({
          type: 'toggle-theme',
          tabId: activeTabId,
          enabled: themeEnabled,
        });
        if (res && res.ok) {
          document.documentElement.dataset.tildeExtLastTheme = themeEnabled ? 'dark' : 'light';
        }
      });
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `error: ${String(err)}`;
    document.documentElement.dataset.tildeExtBridgeError = String(err);
  }
})();
