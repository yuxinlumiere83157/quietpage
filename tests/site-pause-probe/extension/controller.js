import {
  SCRIPT_ID,
  SUPPORTED_MATCHES,
  getPausedOriginsFromDnr,
  originToExcludeMatch,
  siteRuleMatcher,
  syncExcludeMatchesFromDnr,
} from './sync.js';

const dnr = chrome.declarativeNetRequest;
const scripting = chrome.scripting;

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function getMatrixState() {
  const pausedOrigins = await getPausedOriginsFromDnr();
  const expectedExcludeMatches = pausedOrigins.map(originToExcludeMatch).sort();
  const scripts = await scripting.getRegisteredContentScripts({ids: [SCRIPT_ID]});
  const script = scripts[0] || null;
  const storedExcludeMatches = [...(script?.excludeMatches || [])].sort();
  const scriptRegistered = Boolean(script);
  return {
    pausedOrigins,
    expectedExcludeMatches,
    scriptRegistered,
    storedExcludeMatches,
    consistent: scriptRegistered && arraysEqual(storedExcludeMatches, expectedExcludeMatches),
  };
}

async function setPaused(origin, shouldPause, options = {}) {
  const {failScriptStep = false, skipRollback = false} = options;
  const normalized = new URL(origin).origin;
  return navigator.locks.request('site-pause', async () => {
    const rules = await dnr.getDynamicRules();
    const existing = rules.filter(siteRuleMatcher(normalized));
    let addedRuleId = null;
    let removedRules = [];

    // Step 1: Update authoritative DNR dynamic rule (exact origin scope).
    if (shouldPause && existing.length === 0) {
      const used = new Set(rules.map((r) => r.id));
      let id = 1;
      while (used.has(id)) id++;
      await dnr.updateDynamicRules({
        addRules: [
          {
            id,
            priority: 100,
            action: {type: 'allowAllRequests'},
            condition: {
              urlFilter: '|' + normalized + '/',
              resourceTypes: ['main_frame'],
            },
          },
        ],
      });
      addedRuleId = id;
    } else if (!shouldPause && existing.length > 0) {
      removedRules = existing;
      await dnr.updateDynamicRules({removeRuleIds: existing.map((r) => r.id)});
    }

    // Step 2: Converge chrome.scripting excludeMatches from authoritative DNR rules.
    try {
      if (failScriptStep) {
        throw new Error('Injected mid-way failure during scripting excludeMatches update');
      }
      await syncExcludeMatchesFromDnr();
      return {ok: true, state: await getMatrixState()};
    } catch (error) {
      let rolledBack = false;
      if (!skipRollback) {
        if (addedRuleId !== null) {
          await dnr.updateDynamicRules({removeRuleIds: [addedRuleId]});
          rolledBack = true;
        } else if (removedRules.length > 0) {
          await dnr.updateDynamicRules({addRules: removedRules});
          rolledBack = true;
        }
      }
      return {
        ok: false,
        rolledBack,
        error: error?.message || String(error),
        state: await getMatrixState(),
      };
    }
  });
}

async function reconcile() {
  return navigator.locks.request('site-pause', async () => {
    await syncExcludeMatchesFromDnr();
    return getMatrixState();
  });
}

async function clearAllPauses() {
  return navigator.locks.request('site-pause', async () => {
    const rules = await dnr.getDynamicRules();
    if (rules.length > 0) {
      await dnr.updateDynamicRules({removeRuleIds: rules.map((r) => r.id)});
    }
    await syncExcludeMatchesFromDnr();
    return getMatrixState();
  });
}

/**
 * Preserved legacy counterexample:
 * Pause by unregistering the entire host-level content script (breaks same-host other ports).
 */
async function legacyUnregisterPause(origin) {
  const normalized = new URL(origin).origin;
  return navigator.locks.request('site-pause', async () => {
    const rules = await dnr.getDynamicRules();
    const existing = rules.filter(siteRuleMatcher(normalized));
    if (existing.length === 0) {
      const used = new Set(rules.map((r) => r.id));
      let id = 1;
      while (used.has(id)) id++;
      await dnr.updateDynamicRules({
        addRules: [
          {
            id,
            priority: 100,
            action: {type: 'allowAllRequests'},
            condition: {
              urlFilter: '|' + normalized + '/',
              resourceTypes: ['main_frame'],
            },
          },
        ],
      });
    }
    const scripts = await scripting.getRegisteredContentScripts({ids: [SCRIPT_ID]});
    if (scripts.length > 0) {
      await scripting.unregisterContentScripts({ids: [SCRIPT_ID]});
    }
    return {
      pausedOrigins: await getPausedOriginsFromDnr(),
      scriptRegistered: (await scripting.getRegisteredContentScripts({ids: [SCRIPT_ID]})).length > 0,
    };
  });
}

async function legacyReRegisterAll() {
  return navigator.locks.request('site-pause', async () => {
    const rules = await dnr.getDynamicRules();
    if (rules.length > 0) {
      await dnr.updateDynamicRules({removeRuleIds: rules.map((r) => r.id)});
    }
    const scripts = await scripting.getRegisteredContentScripts({ids: [SCRIPT_ID]});
    if (scripts.length === 0) {
      await scripting.registerContentScripts([
        {
          id: SCRIPT_ID,
          js: ['cleaner-main.js'],
          matches: SUPPORTED_MATCHES,
          runAt: 'document_start',
          world: 'MAIN',
          persistAcrossSessions: true,
        },
      ]);
    }
    return getMatrixState();
  });
}

window.probeApi = {
  getMatrixState,
  setPaused,
  reconcile,
  clearAllPauses,
  legacyUnregisterPause,
  legacyReRegisterAll,
};
document.querySelector('#status').textContent = 'controller-ready';
