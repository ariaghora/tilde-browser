(() => {
  try {
    const manifest =
      typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getManifest === 'function'
        ? chrome.runtime.getManifest()
        : null;
    document.documentElement.dataset.tildeSampleExtInjected = '1';
    if (manifest && manifest.version) {
      document.documentElement.dataset.tildeSampleExtVersion = manifest.version;
    }
  } catch {
    // ignore
  }

  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (message && message.type === 'apply-theme') {
          const theme = message.enabled ? 'dark' : 'light';
          document.documentElement.dataset.tildeExtTheme = theme;
          sendResponse({ applied: true, theme });
        }
      });
    }
  } catch {
    // ignore
  }
})();
