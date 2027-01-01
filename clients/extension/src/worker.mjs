import {createClerkClient} from '@clerk/chrome-extension/client';
import profile from '../local-profile.json' with {type: 'json'};
import {boxCall, handleMessage, panelSender} from './worker-core.mjs';
import {
  createFillWorker,
  scheduleLaptopAfterPersist,
} from './approval/worker.mjs';
import {openMacRawSession} from './recorder/raw-port.mjs';
import {createWatchWorker} from './recorder/watch-worker.mjs';
import {
  createStubEmbedder,
  listRecipeMetadata,
  openExtensionRecipeStore,
  persistWatchDump,
} from './recipes/index.mjs';
import {createSpineWiring} from './recipes/spine-wiring.mjs';
import {isDesktopPairingEnabled} from './desktop-pairing.mjs';

const config = __CLERK_CONFIG__;
// G1 spine: off unless built with COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED=1.
const desktopPairing = isDesktopPairingEnabled();
// Register tab listeners synchronously at worker startup. On macOS the host
// must confirm custody before the worker broadcasts recording consent.
let mac = true;
const platform = chrome.runtime.getPlatformInfo().then(info => { mac = info.os === 'mac'; });

/** Lazily opened local recipe store (sql.js + chrome.storage.local). */
let recipeStorePromise = null;
function getRecipeStore() {
  if (!recipeStorePromise) {
    recipeStorePromise = openExtensionRecipeStore().catch((error) => {
      recipeStorePromise = null;
      throw error;
    });
  }
  return recipeStorePromise;
}

const embedder = createStubEmbedder();
// Capture at wiring time: tests restore global chrome after import.
const sessionStorage = chrome.storage.session;
const tabsApi = chrome.tabs;
const windowsApi = chrome.windows;

const watch = createWatchWorker({
  extensionId: profile.extensionId, tabs: tabsApi,
  requiresRawSession: () => mac,
  openRawSession: (expiresAt, lost) => openMacRawSession(chrome.runtime, expiresAt, lost),
  async finishSession(dump) {
    const store = await getRecipeStore();
    const result = await persistWatchDump(dump, {store, embedder});
    // First Stop in the session is practice; later Stops are scored until Kill.
    // Practice mark is consumed only after a successful store. Not awaited: the
    // stop reply is not delayed, and result is returned unchanged.
    void scheduleLaptopAfterPersist(result, store, {
      desktopPairing,
      storage: sessionStorage,
      afterPersist: (nextResult, nextStore, runMeta) => spine.afterPersist(nextResult, nextStore, runMeta),
    });
    return result;
  },
});

async function getClerk() {
  if (!config.publishableKey || chrome.runtime.id !== profile.extensionId) return null;
  const clerk = await createClerkClient({publishableKey: config.publishableKey, background: true});
  clerk.proofOrganization = config.organization;
  // The backend repeats issuer, organization, active human and Box binding checks.
  return clerk;
}
async function readFixture() {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  if (!tab?.id || tab.url !== `${profile.fixtureOrigin}/schedule.html`) return null;
  try { return await chrome.tabs.sendMessage(tab.id, {type: 'read-screen'}); } catch { return null; }
}

const fill = createFillWorker({
  extensionOrigin: profile.extensionOrigin, extensionId: profile.extensionId,
  allowedPanel: panelSender, tabs: tabsApi, windows: windowsApi,
  storage: sessionStorage,
  // Laptop propose-fill path when the extension is built with pairing on.
  // Pairing stays off by default, so live users keep the server path only.
  laptopPath: desktopPairing,
  // One kill stops fill and watch-mode capture in every tab (E0 Finding C).
  // Every watch message is one reaction on `platform`; the kill is one more,
  // attached directly to it (not to a derived promise), so it keeps arrival order: messages before the kill (an Accept clicked
  // while the worker was waking included) are handled first, then stopped;
  // messages after it are refused.
  // Kill clears the practice mark via fill.request's storage.finally, not here:
  // onKill must not touch global chrome (tests restore it after wiring).
  onKill: () => { void platform.then(() => watch.kill(), () => watch.kill()); },
  api: async (path, body) => {
    const response = await boxCall(getClerk, fetch, path, body);
    return response.state === 'connected' ? response.result : null;
  }
});
chrome.runtime.onConnect.addListener(fill.connect);
const spine = createSpineWiring({
  enabled: desktopPairing, runtime: chrome.runtime, fill, storage: sessionStorage,
});

async function recipesStatus() {
  try {
    const store = await getRecipeStore();
    const meta = await listRecipeMetadata(store);
    return {state: 'ok', ...meta};
  } catch {
    return {state: 'ok', recipeCount: 0, recipes: []};
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.watch === true) {
    platform.then(() => watch.ingest(message, sender)).then(
      result => reply(result ?? {state: 'request_refused', storage: mac ? 'mac-host' : 'memory'}),
      () => reply({
        state: 'needs_consent',
        custodyUnavailable: true,
        storage: mac ? 'mac-host' : 'memory',
      }));
    return true;
  }
  if (message?.type === 'synthetic-fill') {
    spine.guardFill(message, () => fill.request(message, sender))
      .then(reply, () => reply({state: 'refused'}));
    return true;
  }
  const handle = async () => {
    if (message?.type === 'sign-out' && panelSender(sender)) {
      await spine.guardFill({action: 'pause'}, () => fill.request({action: 'pause'}, sender));
    }
    return handleMessage(message, sender, {getClerk, fetcher: fetch, readFixture, recipesStatus});
  };
  handle().then(reply, () => reply({state: 'request_refused'}));
  return true;
});
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}).catch(() => {});

// Test/dev hook (service worker global). Synthetic sessions only.
globalThis.__cosmabotWatchDump = (tabId, origin) => watch.dump(tabId, origin);
globalThis.__cosmabotRecipeStatus = () => recipesStatus();
globalThis.__cosmabotSpineStatus = () => spine.status();
