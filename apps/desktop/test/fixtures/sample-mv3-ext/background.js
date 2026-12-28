// MV3 service worker exercising Chrome Extension APIs bridged by Tilde:
// chrome.action, chrome.contextMenus, chrome.cookies, chrome.webNavigation,
// chrome.notifications, expanded chrome.tabs, chrome.commands,
// chrome.runtime.openOptionsPage, chrome.extension.isAllowedFileSchemeAccess,
// chrome.storage.local, and chrome.runtime.onMessage.

const recordedEvents = {
  actionClicked: [],
  contextMenuClicked: [],
  cookieChanged: [],
  webNavCommitted: [],
  webNavCompleted: [],
  commands: [],
  notificationClosed: [],
};

function pushCapped(arr, item, max = 50) {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}

if (chrome.action && chrome.action.onClicked && typeof chrome.action.onClicked.addListener === 'function') {
  chrome.action.onClicked.addListener((tab) => {
    pushCapped(recordedEvents.actionClicked, {
      tabId: tab && typeof tab.id === 'number' ? tab.id : null,
      url: tab && typeof tab.url === 'string' ? tab.url : null,
      ts: Date.now(),
    });
  });
}

if (
  chrome.contextMenus &&
  chrome.contextMenus.onClicked &&
  typeof chrome.contextMenus.onClicked.addListener === 'function'
) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    pushCapped(recordedEvents.contextMenuClicked, {
      menuItemId: info && info.menuItemId !== undefined ? String(info.menuItemId) : null,
      pageUrl: info && typeof info.pageUrl === 'string' ? info.pageUrl : null,
      linkUrl: info && typeof info.linkUrl === 'string' ? info.linkUrl : null,
      selectionText: info && typeof info.selectionText === 'string' ? info.selectionText : null,
      tabId: tab && typeof tab.id === 'number' ? tab.id : null,
      tabUrl: tab && typeof tab.url === 'string' ? tab.url : null,
    });
  });
}

if (chrome.cookies && chrome.cookies.onChanged && typeof chrome.cookies.onChanged.addListener === 'function') {
  chrome.cookies.onChanged.addListener((changeInfo) => {
    pushCapped(recordedEvents.cookieChanged, {
      removed: Boolean(changeInfo && changeInfo.removed),
      cause: changeInfo && typeof changeInfo.cause === 'string' ? changeInfo.cause : null,
      name: changeInfo && changeInfo.cookie ? changeInfo.cookie.name : null,
      value: changeInfo && changeInfo.cookie ? changeInfo.cookie.value : null,
      domain: changeInfo && changeInfo.cookie ? changeInfo.cookie.domain : null,
    });
  });
}

if (chrome.webNavigation) {
  if (
    chrome.webNavigation.onCommitted &&
    typeof chrome.webNavigation.onCommitted.addListener === 'function'
  ) {
    chrome.webNavigation.onCommitted.addListener((details) => {
      pushCapped(recordedEvents.webNavCommitted, {
        tabId: details && typeof details.tabId === 'number' ? details.tabId : null,
        frameId: details && typeof details.frameId === 'number' ? details.frameId : null,
        url: details && typeof details.url === 'string' ? details.url : null,
      });
    });
  }
  if (
    chrome.webNavigation.onCompleted &&
    typeof chrome.webNavigation.onCompleted.addListener === 'function'
  ) {
    chrome.webNavigation.onCompleted.addListener((details) => {
      pushCapped(recordedEvents.webNavCompleted, {
        tabId: details && typeof details.tabId === 'number' ? details.tabId : null,
        frameId: details && typeof details.frameId === 'number' ? details.frameId : null,
        url: details && typeof details.url === 'string' ? details.url : null,
      });
    });
  }
}

if (
  chrome.commands &&
  chrome.commands.onCommand &&
  typeof chrome.commands.onCommand.addListener === 'function'
) {
  chrome.commands.onCommand.addListener((command, tab) => {
    pushCapped(recordedEvents.commands, {
      command: String(command),
      tabId: tab && typeof tab.id === 'number' ? tab.id : null,
    });
  });
}

if (
  chrome.notifications &&
  chrome.notifications.onClosed &&
  typeof chrome.notifications.onClosed.addListener === 'function'
) {
  chrome.notifications.onClosed.addListener((notificationId, byUser) => {
    pushCapped(recordedEvents.notificationClosed, {
      notificationId: String(notificationId),
      byUser: Boolean(byUser),
    });
  });
}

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

  if (message.type === 'get-events') {
    sendResponse({
      ok: true,
      events: {
        actionClicked: [...recordedEvents.actionClicked],
        contextMenuClicked: [...recordedEvents.contextMenuClicked],
        cookieChanged: [...recordedEvents.cookieChanged],
        webNavCommitted: [...recordedEvents.webNavCommitted],
        webNavCompleted: [...recordedEvents.webNavCompleted],
        commands: [...recordedEvents.commands],
        notificationClosed: [...recordedEvents.notificationClosed],
      },
    });
    return false;
  }

  if (message.type === 'reset-events') {
    recordedEvents.actionClicked.length = 0;
    recordedEvents.contextMenuClicked.length = 0;
    recordedEvents.cookieChanged.length = 0;
    recordedEvents.webNavCommitted.length = 0;
    recordedEvents.webNavCompleted.length = 0;
    recordedEvents.commands.length = 0;
    recordedEvents.notificationClosed.length = 0;
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'test-action-state') {
    (async () => {
      try {
        const text = typeof message.text === 'string' ? message.text : '42';
        const color = message.color || '#FF3B30';
        const title = typeof message.title === 'string' ? message.title : 'Dynamic Title 42';
        await chrome.action.setBadgeText({ text });
        await chrome.action.setBadgeBackgroundColor({ color });
        await chrome.action.setTitle({ title });
        const [badgeText, badgeColor, actionTitle] = await Promise.all([
          chrome.action.getBadgeText({}),
          chrome.action.getBadgeBackgroundColor({}),
          chrome.action.getTitle({}),
        ]);
        sendResponse({ ok: true, badgeText, badgeColor, actionTitle });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-action-set-popup') {
    (async () => {
      try {
        const popup = typeof message.popup === 'string' ? message.popup : '';
        await chrome.action.setPopup({ popup });
        const currentPopup = await chrome.action.getPopup({});
        sendResponse({ ok: true, popup: currentPopup });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-context-menu-create') {
    (async () => {
      try {
        await chrome.contextMenus.removeAll();
        const id = typeof message.id === 'string' ? message.id : 'tilde-sample-ctx-1';
        const title = typeof message.title === 'string' ? message.title : 'Inspect with Sample Ext';
        const contexts = Array.isArray(message.contexts) ? message.contexts : ['page', 'selection', 'link'];
        await new Promise((resolve, reject) => {
          chrome.contextMenus.create({ id, title, contexts }, () => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve();
            }
          });
        });
        sendResponse({ ok: true, id, title });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-cookies-set') {
    (async () => {
      try {
        const setRes = await chrome.cookies.set({
          url: message.url,
          name: message.name,
          value: message.value,
          path: message.path || '/',
        });
        sendResponse({ ok: true, cookie: setRes });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-cookies-get') {
    (async () => {
      try {
        const [single, all, stores] = await Promise.all([
          chrome.cookies.get({ url: message.url, name: message.name }),
          chrome.cookies.getAll({ url: message.url }),
          chrome.cookies.getAllCookieStores(),
        ]);
        sendResponse({ ok: true, cookie: single, all, stores });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-cookies-remove') {
    (async () => {
      try {
        const removed = await chrome.cookies.remove({ url: message.url, name: message.name });
        const after = await chrome.cookies.get({ url: message.url, name: message.name });
        sendResponse({ ok: true, removed, after });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-webnav-get-all-frames') {
    (async () => {
      try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId: message.tabId });
        sendResponse({ ok: true, frames });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-notifications') {
    (async () => {
      try {
        const notifId = typeof message.id === 'string' ? message.id : 'tilde-sample-notif-1';
        const createdId = await chrome.notifications.create(notifId, {
          type: 'basic',
          title: message.title || 'Tilde Sample Notification',
          message: message.message || 'Silent E2E notification verification',
        });
        const allBefore = await chrome.notifications.getAll();
        const updated = await chrome.notifications.update(notifId, {
          title: 'Tilde Sample Updated',
          message: 'Updated body',
        });
        const cleared = await chrome.notifications.clear(notifId);
        const allAfter = await chrome.notifications.getAll();
        sendResponse({
          ok: true,
          createdId,
          allBefore,
          updated,
          cleared,
          allAfter,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-tabs-capture') {
    (async () => {
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
        sendResponse({ ok: true, dataUrl });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-tabs-zoom') {
    (async () => {
      try {
        const tabId = message.tabId;
        const initialZoom = await chrome.tabs.getZoom(tabId);
        await chrome.tabs.setZoom(tabId, message.zoomFactor || 1.25);
        const updatedZoom = await chrome.tabs.getZoom(tabId);
        await chrome.tabs.setZoom(tabId, 1.0);
        const restoredZoom = await chrome.tabs.getZoom(tabId);
        sendResponse({ ok: true, initialZoom, updatedZoom, restoredZoom });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-tabs-go-back') {
    (async () => {
      try {
        await chrome.tabs.goBack(message.tabId);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-tabs-go-forward') {
    (async () => {
      try {
        await chrome.tabs.goForward(message.tabId);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-tabs-duplicate') {
    (async () => {
      try {
        const dup = await chrome.tabs.duplicate(message.tabId);
        sendResponse({ ok: true, tab: dup });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-open-options') {
    (async () => {
      try {
        await chrome.runtime.openOptionsPage();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'test-native-send-message') {
    (async () => {
      try {
        const hostName = typeof message.hostName === 'string' ? message.hostName : '';
        const payload = message.payload !== undefined ? message.payload : { ping: true };
        const result = await new Promise((resolve) => {
          chrome.runtime.sendNativeMessage(hostName, payload, (response) => {
            const lastError = chrome.runtime.lastError ? chrome.runtime.lastError.message : null;
            if (lastError) {
              resolve({ ok: false, error: lastError, lastError, response: null });
            } else {
              resolve({ ok: true, response, lastError: null });
            }
          });
        });
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: String(err), lastError: null, response: null });
      }
    })();
    return true;
  }

  if (message.type === 'test-native-connect') {
    (async () => {
      try {
        const hostName = typeof message.hostName === 'string' ? message.hostName : '';
        const outgoing = Array.isArray(message.messages) ? message.messages : [{ seq: 1 }];
        const expectError = Boolean(message.expectError);
        const timeoutMs = typeof message.timeoutMs === 'number' ? message.timeoutMs : 8000;

        const result = await new Promise((resolve) => {
          let settled = false;
          let nextIndex = 0;
          const responses = [];
          let disconnected = false;
          let disconnectError = null;
          let port = null;

          const finish = (ok, extra = {}) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({
              ok,
              portName: port ? port.name : hostName,
              responses,
              disconnected,
              disconnectError,
              ...extra,
            });
          };

          const timer = setTimeout(() => {
            try {
              if (port) port.disconnect();
            } catch {
              // ignore
            }
            finish(false, { error: 'Timed out waiting for native messaging port exchange' });
          }, timeoutMs);

          port = chrome.runtime.connectNative(hostName);
          port.onMessage.addListener((reply) => {
            responses.push(reply);
            if (nextIndex < outgoing.length) {
              const nextPayload = outgoing[nextIndex++];
              try {
                port.postMessage(nextPayload);
              } catch (postErr) {
                finish(false, { error: String(postErr) });
              }
            } else {
              try {
                port.disconnect();
                disconnected = true;
              } catch (discErr) {
                finish(false, { error: String(discErr) });
                return;
              }
              finish(true);
            }
          });

          port.onDisconnect.addListener(() => {
            disconnected = true;
            disconnectError = chrome.runtime.lastError ? chrome.runtime.lastError.message : null;
            finish(expectError ? Boolean(disconnectError) : false);
          });

          if (outgoing.length > 0) {
            const firstPayload = outgoing[nextIndex++];
            port.postMessage(firstPayload);
          }
        });
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: String(err), responses: [], disconnected: true });
      }
    })();
    return true;
  }

  return false;
});
