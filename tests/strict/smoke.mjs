// Strict blocking in a real browser, offline.
//
// Builds a production extension through build.mjs --lists from three fixture lists: a host list
// (network rules), tests/fixtures/strict/list.txt (an Adblock Plus list with $document rules and
// $removeparam rules) and tests/fixtures/strict/hosts.txt (a host list used for strict blocking
// only). Every host resolves to a local server. It then checks:
// - top-level navigations to listed sites open the warning page, with the address and the list;
//   a subdomain is blocked too, an @@ $document exception and an unlisted site are not;
// - "Go back" returns to the previous page;
// - "Continue once" loads the site in that tab only, other tabs still get the warning page,
//   closing the tab removes its session rule, and a browser restart ends it;
// - "Always allow this site" loads the site from then on, the settings page lists it, and
//   removing it there blocks the site again;
// - a frame from a listed site inside another page loads normally;
// - a paused site is not blocked, and a list switched off in the settings page blocks nothing.
//
// Usage: node tests/strict/smoke.mjs   (TEST_BROWSER as for the other browser tests)
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import {realpathSync} from 'node:fs';
import {copyFile, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {checkBudget, loadEnabledSites} from '../../scripts/check-budget.mjs';
import {BLOCKED_HOSTS} from '../perf/lib.mjs';
import {createController} from '../pause/smoke.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const fixtureDir = join(repoRoot, 'tests', 'fixtures', 'strict');
export const DOC_RULESET = 'fixture_doc';
export const HOSTS_RULESET = 'fixture_hosts';
const DOC_LIST = 'Document rule fixture';
const HOSTS_LIST = 'Strict host list fixture';

/**
 * A production build from the fixture lists; checks the budget and the compile reports.
 * `target` is passed to build.mjs (chrome or firefox).
 */
export async function buildStrictExtension(work, {target = 'chrome'} = {}) {
  await writeFile(join(work, 'domains.txt'), BLOCKED_HOSTS[0] + '\n');
  await copyFile(join(fixtureDir, 'list.txt'), join(work, 'fixture.txt'));
  await copyFile(join(fixtureDir, 'hosts.txt'), join(work, 'hosts.txt'));
  const list = (id, name, output, digit, extra = {}) => ({
    id, name, repository: 'example/' + id, license: 'MIT', defaultEnabled: true,
    commit: digit.repeat(40), ...extra, output, files: [{path: output, sha256: digit.repeat(64)}],
  });
  await writeFile(join(work, 'lists.lock.json'), JSON.stringify({lists: [
    list('anti-ad', 'Host list fixture', 'domains.txt', '0'),
    list('fixture-doc', DOC_LIST, 'fixture.txt', '1'),
    list('fixture-hosts', HOSTS_LIST, 'hosts.txt', '2', {strict: true}),
  ]}));
  const distDir = join(work, 'dist');
  const reports = join(work, 'reports');
  await exec(process.execPath,
    ['build.mjs', '--mode', 'prod', '--target', target, '--lists', join(work, 'lists.lock.json'), '--out', distDir, '--report-dir', reports],
    {cwd: repoRoot});
  const budget = await checkBudget(distDir, {sites: await loadEnabledSites(join(repoRoot, 'rules'))});
  assert.deepEqual(budget.errors, [], 'fixture build passes the budget check');
  const manifest = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.web_accessible_resources, [{resources: ['blocked.html'], matches: ['<all_urls>']}]);
  assert.deepEqual(manifest.declarative_net_request.rule_resources.map(resource => resource.id),
    ['anti_ad', DOC_RULESET, 'tracking_params'], 'the strict-only list has no ruleset');

  const doc = JSON.parse(await readFile(join(reports, DOC_RULESET + '.json'), 'utf8')).strict;
  assert.deepEqual([doc.sources[0].acceptedLines, doc.sources[0].exceptionLines, doc.sources[0].skipped.pathRule],
    [1, 1, 1], '$document rules: one accepted, one exception, one with a path skipped');
  assert.deepEqual([doc.output.hosts, doc.output.excluded], [1, 1]);
  const hosts = JSON.parse(await readFile(join(reports, HOSTS_RULESET + '.json'), 'utf8')).strict;
  assert.deepEqual([hosts.sources[0].format, hosts.output.hosts], ['hosts', 2]);
  const params = JSON.parse(await readFile(join(reports, 'tracking_params.json'), 'utf8')).params;
  const fixture = params.sources.find(source => source.name === 'fixture.txt');
  assert.deepEqual([fixture.acceptedLines, fixture.skipped.regex], [1, 1], '$removeparam: one compiled, one skipped');
  console.log(`PASS compile reports (${params.params} tracking parameters)`);
  return distDir;
}

/** Serves a page for every host and records which host and path were requested. */
export function startServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const host = req.headers.host.split(':')[0];
    requests.push({host, url: req.url});
    res.setHeader('Cache-Control', 'no-store');
    const {pathname} = new URL(req.url, 'http://localhost');
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    if (pathname === '/embed') {
      const src = `http://${req.headers['x-frame-host'] ?? 'malware.test'}:${server.address().port}/framed`;
      return res.end(`<!doctype html><title>embed</title><script>window.frameUrl = null;
addEventListener('message', event => { window.frameUrl = event.data; });</script><iframe src="${src}"></iframe>`);
    }
    if (pathname === '/framed') {
      return res.end('<!doctype html><title>framed</title><script>parent.postMessage(location.href, "*")</script>');
    }
    res.end(`<!doctype html><title>${host}</title><p id="page">${host}${req.url}</p>`);
  });
  return new Promise(resolveServer => server.listen(0, '127.0.0.1', () => resolveServer({
    url: (host, path = '/') => `http://${host}:${server.address().port}${path}`,
    served: (host, path) => requests.some(r => r.host === host && (path === undefined || r.url === path)),
    requests,
    reset: () => { requests.length = 0; },
    close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }),
  })));
}

/** Evaluates an expression in the extension's service worker (see createController). */
export async function workerEval(ctl, distDir, expression) {
  const {cdp} = ctl.browser();
  const {name} = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
  for (let attempt = 0; attempt < 50; attempt++) {
    const {targetInfos} = await cdp.send('Target.getTargets');
    for (const worker of targetInfos.filter(t => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'))) {
      const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: worker.targetId, flatten: true});
      try {
        const {result, exceptionDetails} = await cdp.send('Runtime.evaluate', {
          expression: `chrome.runtime.getManifest().name === ${JSON.stringify(name)} ? (async () => ({value: await (${expression})}))() : null`,
          awaitPromise: true, returnByValue: true,
        }, sessionId);
        if (!exceptionDetails && result.value) return result.value.value;
      } finally {
        await cdp.send('Target.detachFromTarget', {sessionId}).catch(() => {});
      }
    }
    await delay(100);
  }
  throw Error('extension service worker not reachable');
}

/** A second tab, driven through its own CDP session. */
async function openTab(ctl, url) {
  const {cdp} = ctl.browser();
  const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
  const evaluate = async expression => {
    const {result, exceptionDetails} = await cdp.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, sessionId);
    if (exceptionDetails) throw Error(JSON.stringify(exceptionDetails));
    return result.value;
  };
  await cdp.send('Page.navigate', {url}, sessionId);
  return {
    evaluate,
    async waitFor(expression) {
      for (let i = 0; i < 100; i++) {
        if (await evaluate(expression).catch(() => false)) return;
        await delay(50);
      }
      throw Error('Condition not reached in second tab: ' + expression);
    },
    close: () => cdp.send('Target.closeTarget', {targetId}),
  };
}

const onWarningPage = "location.pathname === '/blocked.html' && document.readyState === 'complete'";

/** Navigates and checks that the warning page shows `url` from `listName`. */
async function expectWarning(ctl, url, listName, label) {
  await ctl.navigate(url);
  await ctl.waitFor(onWarningPage);
  assert.equal(await ctl.evaluate("document.querySelector('#url').textContent"), url, label + ': address');
  assert.equal(await ctl.evaluate("document.querySelector('#list').textContent"), listName, label + ': list');
  console.log('PASS', label);
}

/** Navigates and checks that the page itself loads. */
async function expectPage(ctl, server, url, label) {
  server.reset();
  await ctl.navigate(url);
  assert.equal(await ctl.evaluate('location.href'), url, label);
  const {hostname, pathname, search} = new URL(url);
  assert.ok(server.served(hostname, pathname + search), label + ': served');
  console.log('PASS', label);
}

async function setListEnabled(ctl, ruleset, on) {
  const id = await ctl.extensionId();
  await ctl.navigate(`chrome-extension://${id}/options.html`);
  const input = `document.querySelector('#lists input[data-ruleset=${ruleset}]')`;
  await ctl.waitFor(input);
  if (await ctl.evaluate(input + '.checked') !== on) {
    await ctl.evaluate(input + '.click()');
    await ctl.waitFor("document.querySelector('#lists-status').dataset.state === 'saved'");
  }
}

async function main() {
  const work = await mkdtemp(join(os.tmpdir(), 'quietpage-strict-'));
  const server = await startServer();
  let ctl;
  try {
    const distDir = await buildStrictExtension(work);
    ctl = createController(distDir, join(work, 'profile'));
    await ctl.start();

    // Listed sites, a subdomain, an exception and an unlisted site.
    const malware = server.url('malware.test', '/download?id=7');
    server.reset();
    await expectWarning(ctl, malware, HOSTS_LIST, 'host list: warning page');
    assert.equal(server.served('malware.test'), false, 'the blocked site gets no request');
    await expectWarning(ctl, server.url('www.phish.test'), HOSTS_LIST, 'host list: subdomain blocked');
    await expectWarning(ctl, server.url('doc-blocked.test', '/a'), DOC_LIST, '$document rule: warning page');
    await expectPage(ctl, server, server.url('ok.doc-blocked.test', '/'), '@@ $document exception: page loads');
    await expectPage(ctl, server, server.url('doc-path.test', '/landing'), '$document rule with a path: skipped');
    await expectPage(ctl, server, server.url('start.test', '/'), 'unlisted site: page loads');

    // Go back.
    await expectWarning(ctl, malware, HOSTS_LIST, 'warning page after start.test');
    await ctl.evaluate("document.querySelector('#back').click()");
    await ctl.waitFor(`location.href === ${JSON.stringify(server.url('start.test', '/'))}`);
    console.log('PASS go back returns to the previous page');

    // Continue once: this tab only, until the tab is closed or the browser restarts.
    await expectWarning(ctl, malware, HOSTS_LIST, 'warning page before continue once');
    const tabId = await ctl.evaluate('chrome.tabs.getCurrent().then(tab => tab.id)');
    server.reset();
    await ctl.evaluate("document.querySelector('#continue').click()");
    await ctl.waitFor(`location.href === ${JSON.stringify(malware)} && document.readyState === 'complete'`);
    assert.ok(server.served('malware.test', '/download?id=7'), 'continue once: page served');
    await expectPage(ctl, server, server.url('malware.test', '/other'), 'continue once: same tab, other page of the site');
    await expectWarning(ctl, server.url('phish.test'), HOSTS_LIST, 'continue once: other listed sites still blocked');
    let rules = await workerEval(ctl, distDir, 'chrome.declarativeNetRequest.getSessionRules()');
    assert.deepEqual(rules.map(rule => [rule.action.type, rule.condition.requestDomains, rule.condition.tabIds]),
      [['allow', ['malware.test'], [tabId]]]);
    const other = await openTab(ctl, malware);
    await other.waitFor(onWarningPage);
    console.log('PASS continue once: another tab still gets the warning page');
    const otherTabId = await other.evaluate('chrome.tabs.getCurrent().then(tab => tab.id)');
    await other.evaluate("document.querySelector('#continue').click()");
    await other.waitFor(`location.href === ${JSON.stringify(malware)}`);
    rules = await workerEval(ctl, distDir, 'chrome.declarativeNetRequest.getSessionRules()');
    assert.deepEqual(rules.map(rule => rule.condition.tabIds[0]).sort(), [tabId, otherTabId].sort());
    await other.close();
    for (let i = 0; i < 50; i++) {
      rules = await workerEval(ctl, distDir, 'chrome.declarativeNetRequest.getSessionRules()');
      if (rules.length === 1) break;
      await delay(100);
    }
    assert.deepEqual(rules.map(rule => rule.condition.tabIds), [[tabId]], 'closing a tab removes its rule');
    console.log('PASS continue once: closing the tab removes its rule');
    await ctl.stop();
    await ctl.start();
    await expectWarning(ctl, malware, HOSTS_LIST, 'continue once: blocked again after a restart');

    // Always allow, then remove the site in the settings page.
    const docSite = server.url('doc-blocked.test', '/b');
    await expectWarning(ctl, docSite, DOC_LIST, 'warning page before always allow');
    await ctl.evaluate("document.querySelector('#always').click()");
    await ctl.waitFor(`location.href === ${JSON.stringify(docSite)} && document.readyState === 'complete'`);
    await expectPage(ctl, server, server.url('doc-blocked.test', '/c'), 'always allow: site loads');
    await expectPage(ctl, server, server.url('sub.doc-blocked.test', '/'), 'always allow: subdomains of the site too');
    const id = await ctl.extensionId();
    await ctl.navigate(`chrome-extension://${id}/options.html`);
    const remove = "document.querySelector('#allowed button[data-site=\"doc-blocked.test\"]')";
    await ctl.waitFor(`!document.querySelector('#strict').hidden && ${remove}`);
    await ctl.evaluate(remove + '.click()');
    await ctl.waitFor("document.querySelector('#allowed-status').dataset.state === 'saved'");
    await expectWarning(ctl, docSite, DOC_LIST, 'removed from the allowed sites: blocked again');

    // A frame from a listed site is left to the network rules.
    server.reset();
    await ctl.navigate(server.url('start.test', '/embed'));
    await ctl.waitFor('window.frameUrl !== null');
    assert.equal(await ctl.evaluate('window.frameUrl'), server.url('malware.test', '/framed'));
    assert.equal(await ctl.evaluate('location.pathname'), '/embed');
    console.log('PASS frame from a listed site loads');

    // The warning page offers no choices inside a frame.
    await ctl.navigate(`chrome-extension://${id}/blocked.html?list=${HOSTS_RULESET}#${malware}`);
    await ctl.waitFor(onWarningPage);
    assert.equal(await ctl.evaluate("document.querySelector('#always').disabled"), false);
    await ctl.navigate(server.url('start.test', '/'));
    await ctl.evaluate(`new Promise(resolve => { const f = document.createElement('iframe');
      f.src = ${JSON.stringify(`chrome-extension://${id}/blocked.html?list=${HOSTS_RULESET}#${malware}`)};
      f.onload = resolve; document.body.append(f); })`);
    const {cdp} = ctl.browser();
    const {targetInfos} = await cdp.send('Target.getTargets');
    // Extension frames in a web page run in their own process, so they are a separate target.
    const frame = targetInfos.find(t => t.type === 'iframe' && t.url.includes('/blocked.html'));
    assert.ok(frame, 'framed warning page target');
    const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: frame.targetId, flatten: true});
    const {result} = await cdp.send('Runtime.evaluate', {expression:
      "['back', 'continue', 'always'].map(id => document.getElementById(id).disabled)", returnByValue: true}, sessionId);
    assert.deepEqual(result.value, [true, true, true], 'framed warning page: buttons disabled');
    console.log('PASS framed warning page offers no choices');

    // Pausing the site turns strict blocking off for it.
    const malwareOrigin = server.url('malware.test').slice(0, -1);
    await ctl.toggle(malwareOrigin, true);
    await expectPage(ctl, server, malware, 'paused site: page loads');
    await ctl.toggle(malwareOrigin, false);
    await expectWarning(ctl, malware, HOSTS_LIST, 'resumed site: warning page');

    // Switching a list off.
    await setListEnabled(ctl, HOSTS_RULESET, false);
    await expectPage(ctl, server, malware, 'host list off: page loads');
    await expectWarning(ctl, docSite, DOC_LIST, 'host list off: other list still blocks');
    await setListEnabled(ctl, DOC_RULESET, false);
    await expectPage(ctl, server, docSite, 'document rule list off: page loads');
    await setListEnabled(ctl, HOSTS_RULESET, true);
    await setListEnabled(ctl, DOC_RULESET, true);
    await expectWarning(ctl, malware, HOSTS_LIST, 'lists on again: warning page');
    console.log('Strict blocking smoke passed');
  } finally {
    await ctl?.stop();
    await server.close();
    await rm(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
