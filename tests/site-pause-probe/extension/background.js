import {syncExcludeMatchesFromDnr} from './sync.js';

chrome.runtime.onInstalled.addListener(async () => {
  await navigator.locks.request('site-pause', async () => {
    await syncExcludeMatchesFromDnr();
  });
});
