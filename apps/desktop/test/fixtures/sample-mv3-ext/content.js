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
})();
