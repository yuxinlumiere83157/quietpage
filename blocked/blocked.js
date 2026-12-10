// The warning page that strict blocking opens instead of a blocked page (see strict.js).
// The address of the blocked page is in the fragment, the list in the `list` parameter.
import { localize, t } from './i18n.js';
import { LISTS } from './lists.js';
import { updateSettings } from './settings.js';
import { allowOnce, siteOf } from './strict.js';

const $ = selector => document.querySelector(selector);
localize();

const blockedUrl = location.hash.slice(1);
const site = siteOf(blockedUrl);
const ruleset = new URLSearchParams(location.search).get('list') ?? '';
$('#url').textContent = blockedUrl;
$('#list').textContent = LISTS.find(list => list.ruleset === ruleset)?.name ?? ruleset;
// The page is web-accessible so that the redirect can open it, which also lets other sites
// embed it. Inside a frame it offers no choices, so that a site cannot get them clicked.
const framed = window.top !== window;
if (!site || framed) {
  $('#continue').disabled = true;
  $('#always').disabled = true;
}
if (framed) $('#back').disabled = true;

function failed(error) {
  $('#status').textContent = t('saveFailed', error.message);
}

$('#back').addEventListener('click', async () => {
  if (history.length > 1) {
    history.back();
  } else {
    const tab = await chrome.tabs.getCurrent();
    await chrome.tabs.remove(tab.id);
  }
});

$('#continue').addEventListener('click', async () => {
  try {
    const tab = await chrome.tabs.getCurrent();
    await allowOnce(tab.id, site);
    location.replace(blockedUrl);
  } catch (error) {
    failed(error);
  }
});

$('#always').addEventListener('click', async () => {
  try {
    await updateSettings(draft => { draft.allowedSites = [...draft.allowedSites, site]; });
    location.replace(blockedUrl);
  } catch (error) {
    failed(error);
  }
});
