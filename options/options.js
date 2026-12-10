import { localize, t } from './i18n.js';
import { LISTS, TRACKING_PARAMS } from './lists.js';
import { exportSettings, importSettings, loadSettings, updateSettings } from './settings.js';
import { compileCustomRules } from './custom-rules.js';

const $ = selector => document.querySelector(selector);
let settings;

localize();

function show(target, state, text) {
  const element = $(target);
  element.dataset.state = state;
  element.textContent = text;
}

/** Applies and stores a change, then redraws; reports the result in `statusTarget`. */
async function change(statusTarget, mutate, doneText = t('saved')) {
  try {
    settings = await updateSettings(mutate);
    show(statusTarget, 'saved', doneText);
  } catch (error) {
    settings = await loadSettings();
    show(statusTarget, 'error', t('saveFailed', error.message));
  }
  render();
}

function renderLists() {
  $('#lists').replaceChildren(...LISTS.map(list => {
    const label = document.createElement('label');
    label.className = 'list';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.ruleset = list.ruleset;
    box.checked = settings.lists[list.ruleset];
    box.addEventListener('change', () => change('#lists-status', draft => { draft.lists[list.ruleset] = box.checked; }));
    const text = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = list.name;
    const details = document.createElement('small');
    details.textContent = [
      list.rules !== undefined && t('listRules', list.rules.toLocaleString()),
      list.strictHosts !== undefined && t('listStrictHosts', list.strictHosts.toLocaleString()),
      list.license && t('listLicense', list.license),
    ].filter(Boolean).join(' · ');
    if (list.homepage) {
      const link = document.createElement('a');
      link.href = list.homepage;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.textContent = list.homepage.replace(/^https:\/\//, '');
      details.append(' · ', link);
    }
    text.append(name, details);
    label.append(box, text);
    return label;
  }));
}

function renderParams() {
  // Only builds with the tracking parameter ruleset show the section.
  $('#params').hidden = !TRACKING_PARAMS;
  if (!TRACKING_PARAMS) return;
  $('#remove-params').checked = settings.removeTrackingParams;
  $('#params-details').textContent = t('paramsHelp', TRACKING_PARAMS.params.toLocaleString());
}

$('#remove-params').addEventListener('change', event => change('#params-status', draft => {
  draft.removeTrackingParams = event.target.checked;
}));

function renderRuleErrors(text) {
  const { rules, hiding, errors } = compileCustomRules(text);
  $('#rule-errors').replaceChildren(...errors.map(error => {
    const item = document.createElement('li');
    item.textContent = t('lineError', error.line, t('ruleError_' + error.code, error.detail), error.text);
    return item;
  }));
  return { rules, hiding, errors };
}

/** The saved element hiding rules, each with a button that deletes its line. */
function renderHiding() {
  const { hiding } = compileCustomRules(settings.customRules);
  const items = hiding.map(({ text }) => {
    const item = document.createElement('li');
    const code = document.createElement('code');
    code.textContent = text;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = t('removeRule');
    remove.addEventListener('click', () => change('#hiding-status', draft => {
      draft.customRules = draft.customRules.split(/\r?\n/).filter(line => line.trim() !== text).join('\n');
    }));
    item.append(code, remove);
    return item;
  });
  if (!items.length) {
    const empty = document.createElement('li');
    empty.textContent = t('hidingNone');
    items.push(empty);
  }
  $('#hiding').replaceChildren(...items);
}

/** Shows stored custom rules in the box, unless it holds edits that are not saved yet. */
let shownRules = '';
function renderCustom() {
  const box = $('#custom');
  if (box.value === settings.customRules) {
    // In sync, for example right after saving the box.
  } else if (box.value === shownRules) {
    box.value = settings.customRules;
    renderRuleErrors(settings.customRules);
  } else if (settings.customRules !== shownRules) {
    show('#rules-status', 'changed', t('rulesChangedElsewhere'));
  }
  shownRules = settings.customRules;
}

function renderPaused() {
  const items = settings.pausedOrigins.map(origin => {
    const item = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = origin;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.dataset.origin = origin;
    remove.textContent = t('removePaused');
    remove.addEventListener('click', () => change('#paused-status', draft => {
      draft.pausedOrigins = draft.pausedOrigins.filter(paused => paused !== origin);
    }));
    item.append(text, remove);
    return item;
  });
  if (!items.length) {
    const empty = document.createElement('li');
    empty.textContent = t('pausedNone');
    items.push(empty);
  }
  $('#paused').replaceChildren(...items);
}

function renderAllowed() {
  // Only builds with strict blocking lists show the section.
  $('#strict').hidden = !LISTS.some(list => list.strict) && settings.allowedSites.length === 0;
  const items = settings.allowedSites.map(site => {
    const item = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = site;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.dataset.site = site;
    remove.textContent = t('removeAllowed');
    remove.addEventListener('click', () => change('#allowed-status', draft => {
      draft.allowedSites = draft.allowedSites.filter(allowed => allowed !== site);
    }));
    item.append(text, remove);
    return item;
  });
  if (!items.length) {
    const empty = document.createElement('li');
    empty.textContent = t('allowedNone');
    items.push(empty);
  }
  $('#allowed').replaceChildren(...items);
}

function render() {
  renderLists();
  renderParams();
  renderCustom();
  renderHiding();
  renderPaused();
  renderAllowed();
}

$('#save-rules').addEventListener('click', async () => {
  const text = $('#custom').value;
  const { rules, hiding, errors } = renderRuleErrors(text);
  await change('#rules-status', draft => { draft.customRules = text; },
    t('rulesSaved', rules.length + hiding.length) + (errors.length ? ' ' + t('rulesSkipped') : ''));
});

$('#export').addEventListener('click', async () => {
  const data = exportSettings(await loadSettings(), chrome.runtime.getManifest().version);
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `quietpage-settings-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('#import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', async event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  let imported;
  try {
    imported = importSettings(await file.text());
  } catch (error) {
    show('#backup-status', 'error', t('importFailed', error.message));
    return;
  }
  $('#custom').value = shownRules;
  await change('#backup-status', () => imported, t('imported'));
});

settings = await loadSettings();
render();
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  settings = await loadSettings();
  render();
});
