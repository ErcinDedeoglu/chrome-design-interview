/**
 * UX Feedback Extension — Background Service Worker (Manifest V3)
 *
 * Routes toolbar actions and registers page access for approved demo sites.
 * The live document owns its feedback mode, which resets on navigation.
 */

import { mutateComments } from './comment-storage.js';

chrome.runtime.onInstalled.addListener(() => {
  console.log('[UX Feedback] Extension installed');
});

const localDemoMatches = chrome.runtime.getManifest().content_scripts[0].matches;
const registrations = new Map();

function tabIdOf(tab) {
  return tab && typeof tab.id === 'number' ? tab.id : null;
}

function demoScriptId(originPattern) {
  return 'demo-' + encodeURIComponent(originPattern);
}

function pageMatch(url) {
  return url.protocol + '//' + url.hostname + '/*';
}

async function getDemoSite(tabId) {
  if (tabId === null) return null;
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url) return null;
  const url = new URL(tab.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  // Chrome host permission patterns apply to the exact scheme and host
  // across ports.
  const originPattern = pageMatch(url);
  const isLocal = localDemoMatches.includes(originPattern);
  const permitted = await chrome.permissions.contains({ origins: [originPattern] });
  const enabled = permitted && (isLocal ||
    (await chrome.scripting.getRegisteredContentScripts({
      ids: [demoScriptId(originPattern)],
    })).length > 0);
  return { originPattern, hostname: url.hostname, enabled };
}

async function readMode(tabId) {
  if (tabId === null) return false;
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: 'GET_MODE' });
    return reply?.mode === true;
  } catch {
    // This document has not loaded the content script.
    return false;
  }
}

async function injectContent(tabId) {
  const target = { tabId };
  await chrome.scripting.insertCSS({ target, files: ['styles/content.css'] });
  await chrome.scripting.executeScript({ target, files: ['scripts/content.js'] });
}

async function ensureContent(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'GET_MODE' });
  } catch {
    await injectContent(tabId);
  }
}

async function registerScript(originPattern) {
  const id = demoScriptId(originPattern);
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
  if (scripts.length) return;
  await chrome.scripting.registerContentScripts([{
    id,
    matches: [originPattern],
    js: ['scripts/content.js'],
    css: ['styles/content.css'],
    runAt: 'document_idle',
    persistAcrossSessions: true,
  }]);
}

async function registerDemo(originPattern) {
  if (localDemoMatches.includes(originPattern)) return;
  if (!registrations.has(originPattern)) {
    const registration = registerScript(originPattern).finally(() => {
      registrations.delete(originPattern);
    });
    registrations.set(originPattern, registration);
  }
  await registrations.get(originPattern);
}

async function enableDemoSite(tabId, requestedPattern) {
  const site = await getDemoSite(tabId);
  if (!site || site.originPattern !== requestedPattern ||
      !await chrome.permissions.contains({ origins: [requestedPattern] })) {
    throw new Error('Demo site access was not granted for this tab.');
  }
  await registerDemo(requestedPattern);
  await ensureContent(tabId);
}

function isExactWebMatch(pattern) {
  try {
    const url = new URL(pattern);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.hostname.includes('*') && pattern === pageMatch(url);
  } catch {
    return false;
  }
}

async function registerGrantedDemo(originPattern) {
  await registerDemo(originPattern);
  const tabs = await chrome.tabs.query({
    url: originPattern,
    active: true,
    lastFocusedWindow: true,
  });
  if (tabs.length) await ensureContent(tabs[0].id);
}

// Chrome can close the action popup when showing its permission prompt.
// Complete registration from the grant in that case as well.
chrome.permissions.onAdded.addListener(({ origins = [] }) => {
  for (const originPattern of origins.filter(isExactWebMatch)) {
    void registerGrantedDemo(originPattern).catch((err) => {
      console.warn('[UX Feedback] Could not register approved demo site:', err.message);
    });
  }
});

async function applyMode(tabId, mode) {
  try {
    const site = await getDemoSite(tabId);
    if (!site?.enabled) throw new Error('Feedback is unavailable on this tab.');
    let reply;
    try {
      reply = await chrome.tabs.sendMessage(tabId, { type: 'SET_MODE', mode });
    } catch {
      // Registration applies on future navigations. A page already open
      // when the extension was installed still needs both UI files.
      await injectContent(tabId);
      reply = await chrome.tabs.sendMessage(tabId, { type: 'SET_MODE', mode });
    }
    return reply;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn('[UX Feedback] Could not set mode on tab', tabId, detail);
    return { injected: false, error: detail };
  }
}

async function toggleMode(tabId) {
  const mode = await readMode(tabId);
  return applyMode(tabId, !mode);
}

/**
 * Write the export to the user's Downloads folder as a .json file.
 *
 * Two things were learned by running this against a genuinely loaded extension:
 *  1. A content-script anchor+Blob click creates the anchor with the right
 *     filename but never starts a download, so the work moved here.
 *  2. `URL.createObjectURL` does not exist in an MV3 service worker, so the
 *     payload is handed over as a data: URL instead.
 */
async function downloadExport(payload, filename) {
  const json = JSON.stringify(payload, null, 2);
  const url = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);
  try {
    const id = await chrome.downloads.download({
      url: url,
      filename: filename,
      saveAs: false,
    });
    return { success: true, downloadId: id, bytes: json.length };
  } catch (err) {
    const detail = String((err && err.message) || chrome.runtime.lastError || err);
    console.warn('[UX Feedback] Export download failed:', detail);
    return { success: false, error: detail };
  }
}

chrome.action.onClicked.addListener((tab) => {
  void toggleMode(tabIdOf(tab));
});

// The popup and the page talk to the worker so both observe the live mode.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'REQUEST_TOGGLE': {
      // The popup has no sender.tab, so it passes tabId explicitly; a content
      // script sends without one and is identified by its own sender.
      const id = message.tabId !== undefined ? message.tabId : tabIdOf(sender.tab);
      toggleMode(id).then(sendResponse);
      return true; // async response
    }
    case 'REQUEST_SET_MODE': {
      const id = message.tabId !== undefined ? message.tabId : tabIdOf(sender.tab);
      applyMode(id, !!message.mode).then(sendResponse);
      return true;
    }
    case 'GET_TAB_MODE': {
      const id = message.tabId !== undefined ? message.tabId : tabIdOf(sender.tab);
      readMode(id).then((mode) => sendResponse({ mode }));
      return true;
    }
    case 'GET_DEMO_SITE':
      getDemoSite(message.tabId).then(
        (site) => sendResponse({ site }),
        (err) => sendResponse({ error: err.message }),
      );
      return true;
    case 'ENABLE_DEMO_SITE':
      enableDemoSite(message.tabId, message.originPattern).then(
        () => sendResponse({ success: true }),
        (err) => sendResponse({ error: err.message }),
      );
      return true;
    case 'MUTATE_COMMENTS':
      mutateComments(message, sender).then(sendResponse);
      return true;
    case 'DOWNLOAD_EXPORT': {
      // Run in the service worker so the download is started from a proper
      // extension context rather than a content script's isolated world.
      downloadExport(message.payload, message.filename).then(sendResponse);
      return true; // async response
    }
    case 'MODE_STATE':
      sendResponse({ received: true });
      return false;
    default:
      return false;
  }
});
