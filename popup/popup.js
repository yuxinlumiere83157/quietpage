import { localize, t } from './i18n.js';
import { LISTS, TRACKING_PARAMS } from './lists.js';
import { CUSTOM_RULE_FIRST_ID, loadSettings, updateSettings } from './settings.js';
import { compileCustomRules } from './custom-rules.js';
import { STRICT_RULE_FIRST_ID } from './strict.js';

const button = document.querySelector('#toggle');
const status = document.querySelector('#status');
let tab;
let origin;
let settings;
let activity = { blocked: 0, matches: [], error: null };
// Firefox offers getMatchedRules only with the declarativeNetRequestFeedback permission
// ("Read your browsing history"), which this extension does not ask for.
const matchesReported = typeof chrome.declarativeNetRequest.getMatchedRules === 'function';

localize();

function setStatus(state, text) {
  status.dataset.state = state;
  status.textContent = text;
}

/** The picker needs the element hiding script's access to every site. */
const pickerAvailable = chrome.runtime.getManifest().host_permissions?.includes('<all_urls>') ?? false;

async function render(changed = false) {
  settings = await loadSettings();
  const paused = settings.pausedOrigins.includes(origin);
  const tools = document.querySelector('#tools');
  tools.hidden = !pickerAvailable;
  document.querySelector('#pick-element').disabled = paused;
  const note = document.querySelector('#tools-note');
  note.hidden = !paused;
  note.textContent = paused ? t('pickPaused') : '';
  setStatus(changed ? 'changed' : paused ? 'paused' : 'active',
    t(paused ? 'statusPaused' : 'statusActive') + (changed ? ' ' + t('statusReload') : ''));
  button.dataset.action = paused ? 'resume' : 'pause';
  button.textContent = t(paused ? 'resumeSite' : 'pauseSite');
  button.hidden = false;
}

/**
 * What each matched rule is. Dynamic rules are the pause rules (ids below
 * CUSTOM_RULE_FIRST_ID), the custom rules in order and the strict blocking rules; static rules
 * belong to a list or to the tracking parameter ruleset, whose redirects are not counted.
 */
function describeMatches(rulesMatchedInfo) {
  const custom = compileCustomRules(settings.customRules);
  const groups = new Map();
  let blocked = 0;
  for (const { rule: { ruleId, rulesetId } } of rulesMatchedInfo) {
    let label;
    let allow;
    // Rules that change the address instead of blocking or allowing the request.
    let redirect = false;
    if (rulesetId === '_dynamic') {
      const index = ruleId - CUSTOM_RULE_FIRST_ID;
      if (index < 0) {
        label = t('matchPause');
        allow = true;
      } else if (ruleId >= STRICT_RULE_FIRST_ID) {
        label = t('matchStrict');
      } else {
        label = t('matchCustom', custom.sources[index] ?? '#' + ruleId);
        allow = custom.rules[index]?.action.type === 'allow';
      }
    } else if (rulesetId === TRACKING_PARAMS?.ruleset) {
      label = t('matchParams');
      redirect = true;
    } else {
      const list = LISTS.find(entry => entry.ruleset === rulesetId);
      label = t('matchList', list?.name ?? rulesetId, ruleId);
      allow = list?.allowRuleIds.includes(ruleId) ?? false;
    }
    if (!allow && !redirect) blocked++;
    // The tracking parameter rules all do the same, so they are shown as one entry.
    const key = redirect ? rulesetId : rulesetId + ':' + ruleId;
    const group = groups.get(key) ?? { label: allow ? label + ' ' + t('matchAllowSuffix') : label, count: 0 };
    group.count++;
    groups.set(key, group);
  }
  return { blocked, matches: [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)) };
}

async function renderActivity() {
  const section = document.querySelector('#activity');
  const list = document.querySelector('#matches');
  const note = document.querySelector('#matches-note');
  if (!matchesReported) {
    section.hidden = false;
    document.querySelector('#count').textContent = '';
    note.hidden = false;
    note.textContent = t('matchesNotReported');
    return;
  }
  try {
    const { rulesMatchedInfo } = await chrome.declarativeNetRequest.getMatchedRules({ tabId: tab.id });
    activity = { ...describeMatches(rulesMatchedInfo), error: null };
  } catch (error) {
    activity = { blocked: 0, matches: [], error: error.message };
  }
  section.hidden = false;
  document.querySelector('#count').textContent = activity.error ? '' : t('blockedCount', activity.blocked);
  list.replaceChildren(...activity.matches.map(({ label, count }) => {
    const item = document.createElement('li');
    item.textContent = count > 1 ? `${label} ×${count}` : label;
    return item;
  }));
  note.hidden = activity.matches.length > 0;
  note.textContent = t(activity.error ? 'matchesUnavailable' : 'matchesNone');
}

function diagnostics() {
  const { version } = chrome.runtime.getManifest();
  const custom = compileCustomRules(settings?.customRules ?? '');
  const lines = [
    `Quietpage ${version}`,
    `URL: ${tab?.url ?? ''}`,
    `Browser: ${navigator.userAgent}`,
    `Lists: ${LISTS.map(list => `${list.name} (${settings?.lists[list.ruleset] ? 'on' : 'off'})`).join(', ')}`,
    `Custom rules: ${custom.rules.length} active, ${custom.errors.length} skipped`,
    ...(TRACKING_PARAMS ? [`Tracking parameters: ${settings?.removeTrackingParams ? 'removed' : 'kept'}`] : []),
    ...(LISTS.some(list => list.strict) ? [`Always-allowed sites: ${settings?.allowedSites.length ?? 'n/a'}`] : []),
    `Site paused: ${origin && settings ? settings.pausedOrigins.includes(origin) : 'n/a'}`,
  ];
  if (!matchesReported) {
    lines.push('Matched rules: not reported by this browser');
  } else if (activity.error) {
    lines.push(`Matched rules: unavailable (${activity.error})`);
  } else {
    lines.push(`Blocked on this page: ${activity.blocked}`, 'Matched rules:');
    for (const { label, count } of activity.matches) lines.push(`  ${label} x${count}`);
  }
  return lines.join('\n') + '\n';
}

button.addEventListener('click', async () => {
  const pause = button.dataset.action === 'pause';
  button.disabled = true;
  try {
    await updateSettings(draft => {
      draft.pausedOrigins = pause
        ? [...draft.pausedOrigins, origin]
        : draft.pausedOrigins.filter(paused => paused !== origin);
    });
    await render(true);
  } catch (error) {
    try {
      await render();
    } catch (readError) {
      button.hidden = true;
      setStatus('error', t('statusUnknown', readError.message));
      return;
    }
    setStatus('error', t('statusChangeFailed', error.message));
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(diagnostics());
    setStatus('copied', t('diagnosticsCopied'));
  } catch (error) {
    setStatus('error', t('copyFailed', error.message));
  }
});
document.querySelector('#options').addEventListener('click', () => chrome.runtime.openOptionsPage());

/** Starts the element picker (picker.js) in the page's top frame, then closes the popup. */
async function startPicker(mode) {
  const target = { tabId: tab.id, frameIds: [0] };
  try {
    await chrome.scripting.executeScript({ target, files: ['picker.js'] });
    await chrome.scripting.executeScript({ target, func: start => globalThis.quietpagePicker.start(start), args: [mode] });
    window.close();
  } catch (error) {
    setStatus('error', t('pickFailed', error.message));
  }
}
document.querySelector('#remove-element').addEventListener('click', () => startPicker('remove'));
document.querySelector('#pick-element').addEventListener('click', () => startPicker('pick'));

try {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url && new URL(tab.url);
  if (url && ['http:', 'https:'].includes(url.protocol)) {
    origin = url.origin;
    document.querySelector('#origin').textContent = origin;
    await render();
    await renderActivity();
  } else {
    settings = await loadSettings();
    setStatus('unsupported', t('statusUnsupported'));
  }
} catch (error) {
  setStatus('error', t('statusReadFailed', error.message));
}
