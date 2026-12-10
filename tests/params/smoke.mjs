// Tracking parameter removal in a real browser, offline.
//
// Uses the production build of tests/strict/smoke.mjs, whose fixture list adds one parameter
// (qp_fixture) to the built-in list. Every host resolves to a local server, which records the
// addresses it is asked for. It checks that:
// - top-level navigations lose the listed parameters, from the built-in list and from the
//   fixture list's $removeparam rule, and keep all other parameters; the server never sees
//   the removed ones;
// - addresses without listed parameters, and look-alike names, are not changed;
// - requests made by the page (a frame, an image) keep their parameters;
// - a paused site keeps its parameters;
// - with the switch in the settings page off, nothing is removed, and on again it is.
//
// Usage: node tests/params/smoke.mjs   (TEST_BROWSER as for the other browser tests)
import assert from 'node:assert/strict';
import os from 'node:os';
import {realpathSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createController} from '../pause/smoke.mjs';
import {buildStrictExtension, startServer} from '../strict/smoke.mjs';

const RULESET = 'tracking_params';

/** Navigates to `path` on `host` and checks the final address and what the server was asked for. */
async function expectAddress(ctl, server, host, path, expectedPath, label) {
  server.reset();
  await ctl.navigate(server.url(host, path));
  assert.equal(await ctl.evaluate('location.href'), server.url(host, expectedPath), label + ': address');
  const pages = server.requests.filter(r => r.host === host && !r.url.startsWith('/favicon'));
  assert.deepEqual(pages.map(r => r.url), [expectedPath], label + ': requested');
  console.log('PASS', label);
}

async function setSwitch(ctl, on) {
  const id = await ctl.extensionId();
  await ctl.navigate(`chrome-extension://${id}/options.html`);
  await ctl.waitFor("!document.querySelector('#params').hidden && /28/.test(document.querySelector('#params-details').textContent)");
  if (await ctl.evaluate("document.querySelector('#remove-params').checked") !== on) {
    await ctl.evaluate("document.querySelector('#remove-params').click()");
    await ctl.waitFor("document.querySelector('#params-status').dataset.state === 'saved'");
  }
  assert.equal((await ctl.enabledRulesets()).includes(RULESET), on, 'ruleset follows the switch');
}

async function main() {
  const work = await mkdtemp(join(os.tmpdir(), 'quietpage-params-'));
  const server = await startServer();
  let ctl;
  try {
    const distDir = await buildStrictExtension(work);
    ctl = createController(distDir, join(work, 'profile'));
    await ctl.start();
    assert.ok((await ctl.enabledRulesets()).includes(RULESET), 'on by default');

    const tracked = '/p?utm_source=news&id=7&fbclid=abc&utm_campaign=x&q=a%20b&gclid=1&qp_fixture=2';
    await expectAddress(ctl, server, 'params.test', tracked, '/p?id=7&q=a%20b', 'listed parameters removed, others kept');
    await expectAddress(ctl, server, 'params.test', '/p?msclkid=1', '/p', 'only listed parameters: query removed');
    await expectAddress(ctl, server, 'params.test', '/p?gclid', '/p', 'parameter without a value');
    await expectAddress(ctl, server, 'params.test', '/p?id=7&utm_sourcex=1&my_fbclid=2&UTM_SOURCE=3',
      '/p?id=7&utm_sourcex=1&my_fbclid=2&UTM_SOURCE=3', 'look-alike names kept');
    await expectAddress(ctl, server, 'params.test', '/utm_source=1/p', '/utm_source=1/p', 'path is not a parameter');
    // `&name=` in the path matches a rule, but there is nothing to remove, so Chrome does not redirect.
    await expectAddress(ctl, server, 'params.test', '/a&utm_source=1/p?id=7', '/a&utm_source=1/p?id=7', '&name= in the path: not changed');

    // Requests made by the page keep their parameters.
    server.reset();
    await ctl.navigate(server.url('params.test', '/p'));
    await ctl.evaluate(`new Promise(resolve => { const f = document.createElement('iframe');
      f.src = ${JSON.stringify(server.url('frame.test', '/framed?utm_source=frame'))}; f.onload = resolve; document.body.append(f); })`);
    await ctl.evaluate(`new Promise(resolve => { const i = new Image(); i.onload = i.onerror = resolve;
      i.src = ${JSON.stringify(server.url('img.test', '/i.gif?fbclid=img'))}; })`);
    assert.ok(server.served('frame.test', '/framed?utm_source=frame'), 'frame keeps its parameters');
    assert.ok(server.served('img.test', '/i.gif?fbclid=img'), 'image keeps its parameters');
    console.log('PASS requests made by the page keep their parameters');

    // A paused site keeps its parameters.
    const origin = server.url('params.test').slice(0, -1);
    await ctl.toggle(origin, true);
    await expectAddress(ctl, server, 'params.test', '/p?utm_source=news&id=7', '/p?utm_source=news&id=7', 'paused site: kept');
    await expectAddress(ctl, server, 'other.test', '/p?utm_source=news&id=7', '/p?id=7', 'other site while one is paused: removed');
    await ctl.toggle(origin, false);
    await expectAddress(ctl, server, 'params.test', '/p?utm_source=news&id=7', '/p?id=7', 'resumed site: removed');

    // The switch in the settings page.
    await setSwitch(ctl, false);
    await expectAddress(ctl, server, 'params.test', tracked, tracked, 'switch off: nothing removed');
    await setSwitch(ctl, true);
    await expectAddress(ctl, server, 'params.test', tracked, '/p?id=7&q=a%20b', 'switch on again: removed');

    // The switch is kept across a restart, when Chrome resets the rulesets to the manifest.
    await setSwitch(ctl, false);
    await ctl.stop();
    await ctl.start();
    assert.equal((await ctl.enabledRulesets()).includes(RULESET), false, 'switch kept after a restart');
    await expectAddress(ctl, server, 'params.test', tracked, tracked, 'after a restart: still off');
    console.log('Tracking parameter smoke passed');
  } finally {
    await ctl?.stop();
    await server.close();
    await rm(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
