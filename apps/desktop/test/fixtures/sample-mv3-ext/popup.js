(() => {
  const nameEl = document.getElementById('ext-name');
  const versionEl = document.getElementById('ext-version');
  const statusEl = document.getElementById('ext-status');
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
  } catch (err) {
    if (statusEl) statusEl.textContent = `error: ${String(err)}`;
  }
})();
