const dnr = chrome.declarativeNetRequest;
const button = document.querySelector('#toggle');
const status = document.querySelector('#status');
let origin;
let paused;

function siteRule(rule) {
  return rule.priority === 100 && rule.action.type === 'allowAllRequests'
    && rule.condition.urlFilter === '|' + origin + '/'
    && rule.condition.resourceTypes?.length === 1 && rule.condition.resourceTypes[0] === 'main_frame';
}

async function render(changed = false) {
  paused = (await dnr.getDynamicRules()).some(siteRule);
  status.textContent = (paused ? '此站点已暂停过滤。' : '此站点已开启过滤。')
    + (changed ? '刷新页面后生效。' : '');
  button.textContent = paused ? '恢复此站点' : '暂停此站点';
  button.hidden = false;
}

button.addEventListener('click', async () => {
  const shouldPause = !paused;
  button.disabled = true;
  try {
    await navigator.locks.request('site-pause', async () => {
      const sync = chrome.scripting && (await import('./pause-sync.js')).syncSiteScripts;
      const rules = await dnr.getDynamicRules();
      const existing = rules.filter(siteRule);
      let addedRuleId = null;
      let removedRules = [];
      if (shouldPause && !existing.length) {
        const used = new Set(rules.map(rule => rule.id));
        let id = 1;
        while (used.has(id)) id++;
        await dnr.updateDynamicRules({addRules: [{id, priority: 100, action: {type: 'allowAllRequests'},
          condition: {urlFilter: '|' + origin + '/', resourceTypes: ['main_frame']}}]});
        addedRuleId = id;
      } else if (!shouldPause && existing.length) {
        removedRules = existing;
        await dnr.updateDynamicRules({removeRuleIds: existing.map(rule => rule.id)});
      }
      if (sync) {
        try {
          await sync();
        } catch (error) {
          const failures = [error.message];
          try {
            if (addedRuleId !== null) {
              await dnr.updateDynamicRules({removeRuleIds: [addedRuleId]});
            } else if (removedRules.length) {
              await dnr.updateDynamicRules({addRules: removedRules});
            }
          } catch (rollbackError) {
            failures.push('恢复网络规则失败：' + rollbackError.message);
          }
          try {
            await sync();
          } catch (syncError) {
            failures.push('恢复站点脚本失败：' + syncError.message);
          }
          throw new Error(failures.join('。'));
        }
      }
    });
    await render(true);
  } catch (error) {
    try {
      await render();
    } catch (readError) {
      button.hidden = true;
      status.textContent = '无法确认过滤状态，请重新打开弹窗。' + readError.message;
      return;
    }
    status.textContent = '更改失败，请重试。' + error.message;
  } finally {
    button.disabled = false;
  }
});

try {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  const url = tab?.url && new URL(tab.url);
  if (url && ['http:', 'https:'].includes(url.protocol)) {
    origin = url.origin;
    document.querySelector('#origin').textContent = origin;
    await render();
  } else {
    status.textContent = '请在 HTTP 或 HTTPS 网页中打开。';
  }
} catch (error) {
  status.textContent = '无法读取站点。' + error.message;
}
