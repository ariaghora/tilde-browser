(() => {
  // Expose direct runtime messaging hook so E2E can inspect service worker state even when popup is cleared.
  if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
    window.__tildeExtSendMessage = (message) => chrome.runtime.sendMessage(message);
  }

  const versionEl = document.getElementById('options-version');
  const manifest =
    typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getManifest === 'function'
      ? chrome.runtime.getManifest()
      : null;
  if (versionEl && manifest) {
    versionEl.textContent = `${manifest.name} v${manifest.version}`;
  }
  document.documentElement.dataset.tildeExtOptionsReady = '1';
})();
