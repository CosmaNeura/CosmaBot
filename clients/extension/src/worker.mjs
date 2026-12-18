import {createClerkClient} from '@clerk/chrome-extension/client';
import profile from '../local-profile.json' with {type: 'json'};
import {handleMessage} from './worker-core.mjs';
import {openMacRawSession} from './recorder/raw-port.mjs';
import {createWatchWorker} from './recorder/watch-worker.mjs';

const config = __CLERK_CONFIG__;
// Register tab listeners synchronously at worker startup. On macOS the host
// must confirm custody before the worker broadcasts recording consent.
let mac = true;
const platform = chrome.runtime.getPlatformInfo().then(info => { mac = info.os === 'mac'; });
const watch = createWatchWorker({
  extensionId: profile.extensionId, tabs: chrome.tabs,
  requiresRawSession: () => mac,
  openRawSession: (expiresAt, lost) => openMacRawSession(chrome.runtime, expiresAt, lost),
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
  handleMessage(message, sender, {getClerk, fetcher: fetch, readFixture}).then(reply, () => reply({state: 'request_refused'}));
  return true;
});
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}).catch(() => {});

// Test/dev hook (service worker global). Synthetic sessions only.
globalThis.__cosmabotWatchDump = (tabId, origin) => watch.dump(tabId, origin);
