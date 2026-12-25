(() => {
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
