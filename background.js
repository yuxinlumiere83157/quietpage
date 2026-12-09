import { syncSiteScripts } from './pause-sync.js';

let pending;
function reconcile() {
  pending ??= navigator.locks.request('site-pause', () => syncSiteScripts())
    .catch(error => console.error('Could not synchronize site scripts', error))
    .finally(() => { pending = undefined; });
  return pending;
}

chrome.runtime.onInstalled.addListener(reconcile);
chrome.runtime.onStartup.addListener(reconcile);
chrome.permissions.onAdded.addListener(reconcile);
void reconcile();
