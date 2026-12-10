import { MESSAGE_TYPE, PICKER_SAVE_TYPE, forgetSettings, handleCosmeticMessage, handlePickerSave } from './cosmetic.js';
import { SETTINGS_KEY, reconcile } from './settings.js';
import { forgetTab } from './strict.js';

// Applies the stored settings: enabled list rulesets, pause and custom rules, and site
// script registrations. Chrome resets enabled rulesets to the manifest defaults on every
// extension update, so this runs on install and update, on browser start, and whenever
// the worker starts.
let pending;
function apply() {
  pending ??= reconcile()
    .catch(error => console.error('Could not apply the settings', error))
    .finally(() => { pending = undefined; });
  return pending;
}

chrome.runtime.onInstalled.addListener(apply);
chrome.runtime.onStartup.addListener(apply);
chrome.permissions.onAdded.addListener(apply);
// Element hiding requests from the content script (cosmetic-content.js) and rules saved by
// the element picker (picker.js).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === MESSAGE_TYPE) {
    handleCosmeticMessage(message, sender).then(sendResponse, error => {
      console.error('Element hiding failed', error);
      sendResponse({ active: false });
    });
    return true;
  }
  if (message?.type === PICKER_SAVE_TYPE) {
    handlePickerSave(message, sender).then(sendResponse, error => {
      console.error('Could not save the picked rule', error);
      sendResponse({ ok: false, error: error.message });
    });
    return true;
  }
  return false;
});
// "Continue once" on the warning page allows a site in one tab; the rule goes with the tab.
chrome.tabs.onRemoved.addListener(tabId => {
  forgetTab(tabId).catch(error => console.error('Could not remove the rules of a closed tab', error));
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && SETTINGS_KEY in changes) forgetSettings();
});
// Per-tab count of blocked requests on the toolbar button.
chrome.declarativeNetRequest.setExtensionActionOptions?.({ displayActionCountAsBadgeText: true })
  ?.catch(error => console.error('Could not enable the block count badge', error));
void apply();
