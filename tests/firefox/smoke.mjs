// The Firefox build in a real Firefox, offline.
//
// Builds the fixture extension of tests/strict/smoke.mjs with --target firefox and installs it
// over WebDriver BiDi. Firefox sends every request through a local proxy, which serves a page
// for any host and records what was requested, so nothing leaves the machine. It then checks:
// - list rules block requests, and element hiding rules hide elements (generic and per site);
// - tracking parameters are removed from page addresses and other parameters are kept;
// - strict blocking: the warning page with the address and the list, "Go back", "Continue once"
//   (that tab only; closing the tab removes its rule) and "Always allow this site"; an
//   exception and a frame inside another page load normally;
// - a paused site gets none of the above, and switched-off lists and the tracking parameter
//   switch take effect;
// - after a browser restart (the extension is installed permanently, which needs an unsigned
//   add-on to be allowed: Firefox Developer Edition or Nightly) the settings still apply;
// - temporary removal and the element picker, started the way the popup starts them, with real
//   mouse and keyboard input; the picked rule applies at once and after a reload;
// - a newer version installed over it keeps the settings, the pause and the picked rule.
//
// Usage: node tests/firefox/smoke.mjs   (FIREFOX_BINARY: path to the firefox executable)
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import {realpathSync} from 'node:fs';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join, relative} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {FIREFOX_ADDON_ID} from '../../build.mjs';
import {createDeterministicZip} from '../../scripts/zip.mjs';
import {BLOCKED_HOSTS} from '../perf/lib.mjs';
import {buildStrictExtension} from '../strict/smoke.mjs';
import {launchFirefox} from './bidi.mjs';

const BINARY = process.env.FIREFOX_BINARY ?? 'firefox';
// The extension's internal UUID, fixed so that its pages have a known address.
const UUID = '0b6e1f0c-7a51-4c2e-9f5e-2d7c3a9b8e41';
const BASE = `moz-extension://${UUID}/`;
const DOC_LIST = 'Document rule fixture';
const HOSTS_LIST = 'Strict host list fixture';

/** A forward proxy that answers every http request itself; https is refused. */
function startProxy() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    requests.push({host: url.hostname, path: url.pathname + url.search});
    res.setHeader('Cache-Control', 'no-store');
    if (url.pathname.endsWith('.gif')) {
      res.writeHead(200, {'Content-Type': 'image/gif'});
      return res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
    }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    if (url.pathname === '/page') {
      return res.end(`<!doctype html><title>page</title>
<img src="http://${BLOCKED_HOSTS[0]}/b.gif"><img src="http://ads.fixture.test/c.gif"><img src="http://allowed.test/a.gif">
<div class="qp-fixture-ad" id="generic">ad</div><div class="qp-site-ad" id="site">ad</div><div id="content">content</div>`);
    }
    if (url.pathname === '/embed') {
      return res.end(`<!doctype html><title>embed</title><script>window.frameUrl = null;
addEventListener('message', event => { window.frameUrl = event.data; });</script><iframe src="http://phish.test/framed"></iframe>`);
    }
    if (url.pathname === '/framed') {
      return res.end('<!doctype html><title>framed</title><script>parent.postMessage(location.href, "*")</script>');
    }
    res.end(`<!doctype html><title>${url.hostname}</title><p id="page">${url.hostname}${url.pathname}</p>`);
  });
  server.on('connect', (req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    served: (host, path) => requests.some(r => r.host === host && (path === undefined || r.path === path)),
    requests,
    reset: () => { requests.length = 0; },
    close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }),
  })));
}

function prefsFor(port) {
  return {
    'extensions.webextensions.uuids': JSON.stringify({[FIREFOX_ADDON_ID]: UUID}),
    // Unsigned add-ons can be installed permanently (honoured by Developer Edition and Nightly).
    'xpinstall.signatures.required': false,
    'network.proxy.type': 1,
    'network.proxy.http': '127.0.0.1',
    'network.proxy.http_port': port,
    'network.proxy.ssl': '127.0.0.1',
    'network.proxy.ssl_port': port,
    'network.proxy.no_proxies_on': '',
    'network.proxy.allow_hijacking_localhost': true,
    'dom.security.https_first': false,
    'dom.security.https_only_mode': false,
    'browser.fixup.alternate.enabled': false,
    'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false,
  };
}

/** Page helpers on top of a BiDi session. */
function controller(ff) {
  const evaluate = async (context, expression) => {
    const {result, exceptionDetails} = await ff.send('script.evaluate', {
      expression: `(async () => JSON.stringify(await (async () => (${expression}))()))()`,
      target: {context}, awaitPromise: true, resultOwnership: 'none',
    }).catch(error => ({exceptionDetails: {text: error.message}}));
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.text}`);
    return result.value === undefined ? undefined : JSON.parse(result.value);
  };
  const tabs = async () => (await ff.send('browsingContext.getTree', {maxDepth: 0})).contexts;
  const url = async context => (await tabs()).find(tab => tab.context === context)?.url;
  const waitFor = async (description, check, timeoutMs = 10000) => {
    const end = Date.now() + timeoutMs;
    let last;
    for (;;) {
      try {
        last = await check();
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      if (Date.now() > end) throw new Error(`Timed out waiting for ${description} (last: ${JSON.stringify(last)})`);
      await delay(100);
    }
  };
  return {
    evaluate, url, waitFor,
    async newTab() {
      return (await ff.send('browsingContext.create', {type: 'tab'})).context;
    },
    /** A left click at a point of the page, as real input. */
    async click(context, {x, y}) {
      await ff.send('input.performActions', {context, actions: [{type: 'pointer', id: 'mouse', parameters: {pointerType: 'mouse'}, actions: [
        {type: 'pointerMove', x: Math.round(x), y: Math.round(y)}, {type: 'pointerDown', button: 0}, {type: 'pointerUp', button: 0},
      ]}]});
    },
    async key(context, value) {
      await ff.send('input.performActions', {context, actions: [{type: 'key', id: 'keyboard', actions: [{type: 'keyDown', value}, {type: 'keyUp', value}]}]});
    },
    async closeTab(context) {
      await ff.send('browsingContext.close', {context});
    },
    /**
     * Loads `target` and waits until the tab shows `expected` (a prefix) and has loaded. The tab
     * goes to about:blank first, so that the previous page cannot match.
     */
    async go(context, target, expected = target) {
      await ff.send('browsingContext.navigate', {context, url: 'about:blank', wait: 'complete'});
      ff.send('browsingContext.navigate', {context, url: target, wait: 'none'}).catch(() => {});
      await waitFor(`${expected} in the tab`, async () => (await url(context))?.startsWith(expected) &&
        await evaluate(context, "document.readyState === 'complete'"));
      return url(context);
    },
    /**
     * Extension pages cannot be opened by BiDi navigation, so they are opened from the browser
     * window (which needs MOZ_REMOTE_ALLOW_SYSTEM_ACCESS, set by launchFirefox).
     */
    async openExtensionPage(path) {
      const before = new Set((await tabs()).map(tab => tab.context));
      const [window] = (await ff.send('browsingContext.getTree', {'moz:scope': 'chrome', maxDepth: 0})).contexts;
      await ff.send('script.evaluate', {
        expression: `gBrowser.selectedTab = gBrowser.addTab(${JSON.stringify(BASE + path)}, {triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal()}); null`,
        target: {context: window.context}, awaitPromise: false,
      });
      const context = await waitFor('the extension page', async () => (await tabs()).find(tab => !before.has(tab.context))?.context);
      await waitFor('the extension page to load', () => evaluate(context, "document.readyState === 'complete' && typeof chrome.runtime.id === 'string'"));
      return context;
    },
  };
}

const settingsOf = 'chrome.storage.local.get("settings").then(items => items.settings)';
const update = change => `import("./settings.js").then(m => m.updateSettings(draft => { ${change} })).then(() => true)`;

/** Firefox installs only packed add-ons permanently. */
async function zipDirectory(dir, zipPath) {
  const entries = [];
  for (const entry of await readdir(dir, {recursive: true, withFileTypes: true})) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    entries.push({name: relative(dir, path).split('\\').join('/'), data: await readFile(path)});
  }
  await writeFile(zipPath, createDeterministicZip(entries).buffer);
}

async function run() {
  const work = await mkdtemp(join(os.tmpdir(), 'quietpage-firefox-smoke-'));
  const proxy = await startProxy();
  let ff;
  try {
    const distDir = await buildStrictExtension(work, {target: 'firefox'});
    const xpi = join(work, 'quietpage.xpi');
    await zipDirectory(distDir, xpi);
    ff = await launchFirefox({binary: BINARY, prefs: prefsFor(proxy.port)});
    const installed = await ff.send('webExtension.install', {extensionData: {type: 'archivePath', path: xpi}, 'moz:permanent': true});
    assert.equal(installed.extension, FIREFOX_ADDON_ID);
    let c = controller(ff);
    let options = await c.openExtensionPage('options.html');
    await c.waitFor('the settings to be applied', async () => {
      const state = await c.evaluate(options, `(async () => ({
        rulesets: (await chrome.declarativeNetRequest.getEnabledRulesets()).sort(),
        strict: (await chrome.declarativeNetRequest.getDynamicRules()).filter(rule => rule.action.type === 'redirect').length,
        scripts: (await chrome.scripting.getRegisteredContentScripts()).map(script => script.id),
      }))()`);
      return JSON.stringify(state.rulesets) === JSON.stringify(['anti_ad', 'fixture_doc', 'tracking_params']) &&
        state.strict === 2 && state.scripts.includes('cosmetic');
    });
    console.log('PASS installed: list rulesets, strict blocking rules and the element hiding script');

    // A page with blocked requests, hidden elements and tracking parameters.
    const query = '?utm_source=news&qp_fixture=1&keep=2';
    const checkPage = async (context, {paused}) => {
      proxy.reset();
      const final = await c.go(context, 'http://site.test/page' + query, 'http://site.test/page');
      assert.equal(final, 'http://site.test/page' + (paused ? query : '?keep=2'), 'tracking parameters');
      await delay(300);
      assert.equal(proxy.served(BLOCKED_HOSTS[0]), paused, 'host list rule');
      assert.equal(proxy.served('ads.fixture.test'), paused, 'Adblock Plus network rule');
      assert.ok(proxy.served('allowed.test'), 'unlisted host');
      const hidden = () => c.evaluate(context, "['generic', 'site', 'content'].map(id => getComputedStyle(document.getElementById(id)).display === 'none')");
      if (paused) {
        await delay(500);
        assert.deepEqual(await hidden(), [false, false, false], 'nothing hidden on a paused site');
      } else {
        await c.waitFor('element hiding', async () => JSON.stringify(await hidden()) === '[true,true,false]');
      }
    };
    const tab = await c.newTab();
    await checkPage(tab, {paused: false});
    console.log('PASS blocked requests, element hiding, tracking parameters removed');

    // Strict blocking. The warning page has the blocked address in its fragment.
    const warningUrl = (ruleset, target) => `${BASE}blocked.html?list=${ruleset}#${target}`;
    const warning = async (context, target, ruleset, list) => {
      await c.go(context, target, warningUrl(ruleset, target));
      await c.waitFor('the warning page text', async () =>
        (await c.evaluate(context, "document.querySelector('#url').textContent")) === target &&
        (await c.evaluate(context, "document.querySelector('#list').textContent")) === list);
    };
    await c.go(tab, 'http://site.test/');
    await warning(tab, 'http://doc-blocked.test/start', 'fixture_doc', DOC_LIST);
    await warning(tab, 'http://www.doc-blocked.test/', 'fixture_doc', DOC_LIST);
    assert.equal(await c.go(tab, 'http://ok.doc-blocked.test/'), 'http://ok.doc-blocked.test/', 'the $document exception loads');
    // Go back needs the previous page in the tab's history: follow a link from it.
    await c.go(tab, 'http://site.test/');
    await c.evaluate(tab, "(location.href = 'http://doc-blocked.test/start', null)");
    await c.waitFor('the warning page', async () => (await c.url(tab)) === warningUrl('fixture_doc', 'http://doc-blocked.test/start') &&
      await c.evaluate(tab, "document.readyState === 'complete'"));
    await c.evaluate(tab, "document.querySelector('#back').click()");
    await c.waitFor('Go back', async () => (await c.url(tab)) === 'http://site.test/');
    console.log('PASS warning page: address, list, exception, Go back');

    await warning(tab, 'http://doc-blocked.test/start', 'fixture_doc', DOC_LIST);
    proxy.reset();
    await c.evaluate(tab, "document.querySelector('#continue').click()");
    await c.waitFor('Continue once', async () => (await c.url(tab)) === 'http://doc-blocked.test/start');
    assert.ok(proxy.served('doc-blocked.test', '/start'));
    const page = await c.newTab();
    await warning(page, 'http://doc-blocked.test/start', 'fixture_doc', DOC_LIST);
    const sessionRules = () => c.evaluate(options, 'chrome.declarativeNetRequest.getSessionRules()');
    assert.equal((await sessionRules()).length, 1, 'one session rule');
    await c.closeTab(tab);
    await c.waitFor('the session rule to go with its tab', async () => (await sessionRules()).length === 0);
    console.log('PASS Continue once: that tab only, removed with the tab');

    await warning(page, 'http://malware.test/', 'fixture_hosts', HOSTS_LIST);
    await c.evaluate(page, "document.querySelector('#always').click()");
    await c.waitFor('Always allow', async () => (await c.url(page)) === 'http://malware.test/');
    assert.deepEqual((await c.evaluate(options, settingsOf)).allowedSites, ['malware.test']);
    assert.equal(await c.go(page, 'http://sub.malware.test/'), 'http://sub.malware.test/', 'subdomains are allowed too');
    console.log('PASS Always allow this site');

    proxy.reset();
    await c.go(page, 'http://site.test/embed');
    await c.waitFor('the frame', () => c.evaluate(page, 'window.frameUrl'));
    assert.equal(await c.evaluate(page, 'window.frameUrl'), 'http://phish.test/framed', 'a listed site in a frame loads');
    assert.ok(proxy.served('phish.test', '/framed'));
    console.log('PASS frames are not redirected');

    // Paused sites, list switches and the tracking parameter switch.
    assert.ok(await c.evaluate(options, update("draft.pausedOrigins = ['http://phish.test', 'http://site.test'];")));
    await checkPage(page, {paused: true});
    assert.equal(await c.go(page, 'http://phish.test/'), 'http://phish.test/', 'a paused site is not strictly blocked');
    console.log('PASS paused sites: nothing blocked, hidden, removed or redirected');

    assert.ok(await c.evaluate(options, update('draft.pausedOrigins = []; draft.lists.fixture_hosts = false; draft.removeTrackingParams = false;')));
    assert.equal(await c.go(page, 'http://phish.test/'), 'http://phish.test/', 'a switched-off strict list blocks nothing');
    assert.equal(await c.go(page, 'http://site.test/page?utm_source=news&keep=2'), 'http://site.test/page?utm_source=news&keep=2',
      'tracking parameters are kept when the switch is off');
    assert.ok(await c.evaluate(options, update("draft.lists.fixture_hosts = true; draft.removeTrackingParams = true; draft.pausedOrigins = ['http://site.test'];")));
    await warning(page, 'http://phish.test/', 'fixture_hosts', HOSTS_LIST);
    console.log('PASS list and tracking parameter switches');

    // Restart: the permanent installation keeps the extension, its settings and its rules.
    await ff.close({keepProfile: true});
    ff = await launchFirefox({binary: BINARY, prefs: prefsFor(proxy.port), profile: ff.profile});
    c = controller(ff);
    options = await c.openExtensionPage('options.html');
    const settings = await c.evaluate(options, settingsOf);
    assert.deepEqual([settings.pausedOrigins, settings.allowedSites], [['http://site.test'], ['malware.test']]);
    const restarted = await c.newTab();
    await warning(restarted, 'http://phish.test/', 'fixture_hosts', HOSTS_LIST);
    assert.equal(await c.go(restarted, 'http://malware.test/'), 'http://malware.test/', 'always-allowed site');
    await checkPage(restarted, {paused: true});
    assert.ok(await c.evaluate(options, update('draft.pausedOrigins = [];')));
    await checkPage(restarted, {paused: false});
    console.log('PASS after a restart: settings, strict blocking, pause and resume');

    // The picker, started the way the popup starts it (it needs the page's tab id).
    const startPicker = mode => c.evaluate(options, `(async () => {
      const [tab] = await chrome.tabs.query({url: 'http://site.test/*'});
      const target = {tabId: tab.id, frameIds: [0]};
      await chrome.scripting.executeScript({target, files: ['picker.js']});
      await chrome.scripting.executeScript({target, func: mode => globalThis.quietpagePicker.start(mode), args: [${JSON.stringify(mode)}]});
      return true;
    })()`);
    const center = id => c.evaluate(restarted, `(() => {
      const rect = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    })()`);
    const contentHidden = () => c.evaluate(restarted, "getComputedStyle(document.getElementById('content')).display === 'none'");
    await startPicker('remove');
    await c.click(restarted, await center('content'));
    await c.waitFor('temporary removal', contentHidden);
    await c.key(restarted, '\uE00C');
    await checkPage(restarted, {paused: false});
    console.log('PASS temporary removal, undone by a reload');
    await startPicker('pick');
    await c.click(restarted, await center('content'));
    await delay(300);
    await c.key(restarted, '\uE007');
    await c.waitFor('the picked rule', async () => (await c.evaluate(options, settingsOf)).customRules.includes('site.test###content'));
    await c.waitFor('the picked rule to apply', contentHidden);
    await c.go(restarted, 'http://site.test/page');
    await c.waitFor('the picked rule after a reload', contentHidden);
    console.log('PASS element picker: saved rule applies at once and after a reload');

    // An update installed over the current version keeps the settings.
    assert.ok(await c.evaluate(options, update("draft.pausedOrigins = ['http://site.test'];")));
    const manifestPath = join(distDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.version += '.1';
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    const updateXpi = join(work, 'quietpage-update.xpi');
    await zipDirectory(distDir, updateXpi);
    await ff.send('webExtension.install', {extensionData: {type: 'archivePath', path: updateXpi}, 'moz:permanent': true});
    options = await c.waitFor('the updated extension', async () => {
      const context = await c.openExtensionPage('options.html');
      return (await c.evaluate(context, 'chrome.runtime.getManifest().version')) === manifest.version && context;
    });
    const kept = await c.evaluate(options, settingsOf);
    assert.deepEqual([kept.pausedOrigins, kept.allowedSites], [['http://site.test'], ['malware.test']]);
    assert.ok(kept.customRules.includes('site.test###content'));
    await checkPage(restarted, {paused: true});
    await warning(restarted, 'http://phish.test/', 'fixture_hosts', HOSTS_LIST);
    assert.ok(await c.evaluate(options, update('draft.pausedOrigins = [];')));
    await c.go(restarted, 'http://site.test/page');
    await c.waitFor('the picked rule after the update', contentHidden);
    console.log('PASS update in place: settings, pause, strict blocking and the picked rule kept');
    console.log('Firefox smoke passed');
  } catch (error) {
    if (ff) console.error(ff.log().split('\n').filter(line => /quietpage|moz-extension|JavaScript error/i.test(line)).slice(-20).join('\n'));
    throw error;
  } finally {
    await ff?.close();
    await proxy.close();
    await rm(work, {recursive: true, force: true});
  }
}

const isMain = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) await run();
