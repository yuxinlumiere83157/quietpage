// Temporary removal and the element picker in a real browser, offline.
//
// Builds the element hiding fixture extension (see tests/cosmetic/smoke.mjs) and serves
// tests/fixtures/picker/page.html on picker.test. Everything is driven through the shipped
// popup, the picker's own panel (mouse and keyboard events at screen positions) and the
// options page:
// - temporary removal hides the clicked element; the panel stays where it is when the pointer
//   reaches it, "Move panel" moves it to the other corner and back, "Done" ends the mode, and a
//   reload brings the element back;
// - the picker proposes a selector, widens and narrows it, counts and previews matches, and
//   saves `picker.test##selector`, which hides at once and after a reload; page click
//   handlers never see the clicks and page styles do not hide the panel;
// - the rule still applies with the list switched off, not while the site is paused, and not
//   after it is deleted in the options page;
// - element hiding rules typed into the options page apply, with per-line errors.
// The page is served with a Content-Security-Policy that allows only its own stylesheet.
//
// Usage: node tests/picker/smoke.mjs   (TEST_BROWSER as for the other browser tests)
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {buildFixtureExtension, setListEnabled} from '../cosmetic/smoke.mjs';
import {createController} from '../pause/smoke.mjs';

const fixture = fileURLToPath(new URL('../fixtures/picker/page.html', import.meta.url));
const SPONSORED = {'sponsored-1': 'hidden', 'sponsored-2': 'hidden'};
const ALL_VISIBLE = {temporary: 'visible', regular: 'visible', 'sponsored-1': 'visible', 'sponsored-2': 'visible'};

function startServer() {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (new URL(req.url, 'http://localhost').pathname !== '/') {
      res.writeHead(204);
      return res.end();
    }
    // Only the page's own stylesheet may load: the picker must not depend on inline <style>.
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "style-src 'nonce-fixture'"});
    res.end(await readFile(fixture));
  });
  return new Promise(resolveServer => server.listen(0, '127.0.0.1', () => resolveServer({
    site: `http://picker.test:${server.address().port}`,
    close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }),
  })));
}

/** Mouse and keyboard input to the page tab, and access to the picker's closed shadow root. */
function pageInput(ctl) {
  const cdp = () => ctl.browser().cdp;
  const sid = () => ctl.session();
  const send = (method, params) => cdp().send(method, params, sid());

  async function click({x, y}) {
    await send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
    await send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', clickCount: 1});
    await send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', clickCount: 1});
  }
  async function center(selector) {
    return ctl.evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    })()`);
  }
  async function key(name, code) {
    await send('Input.dispatchKeyEvent', {type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code});
    await send('Input.dispatchKeyEvent', {type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code});
  }
  /** The node in the picker's shadow root with this attribute value (DOM.getDocument pierces closed roots). */
  async function pickerNode(attribute, value) {
    const {root} = await send('DOM.getDocument', {depth: -1, pierce: true});
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      const attrs = node.attributes ?? [];
      for (let i = 0; i < attrs.length; i += 2) {
        if (attrs[i] === attribute && attrs[i + 1].split(' ').includes(value)) return node.nodeId;
      }
      stack.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
    }
    return null;
  }
  async function property(nodeId, name) {
    const {object} = await send('DOM.resolveNode', {nodeId});
    const {result} = await send('Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration: `function () { return this[${JSON.stringify(name)}]; }`, returnByValue: true,
    });
    return result.value;
  }
  async function press(action) {
    const nodeId = await pickerNode('data-action', action);
    assert.ok(nodeId, 'picker button ' + action);
    assert.equal(await property(nodeId, 'disabled'), false, action + ' enabled');
    const {model} = await send('DOM.getBoxModel', {nodeId});
    const [x1, y1, , , x3, y3] = model.content;
    await click({x: (x1 + x3) / 2, y: (y1 + y3) / 2});
  }
  async function box(className) {
    const {model} = await send('DOM.getBoxModel', {nodeId: await pickerNode('class', className)});
    return {width: model.width, height: model.height, top: model.content[1]};
  }
  async function text(className) {
    return property(await pickerNode('class', className), 'textContent');
  }
  async function selector() {
    return property(await pickerNode('type', 'text'), 'value');
  }
  return {click, center, key, press, box, text, selector};
}

/** Opens the popup for the fixture tab in a second tab and clicks one of its buttons. */
async function popupButton(ctl, site, button) {
  const cdp = ctl.browser().cdp;
  const id = await extensionId(ctl);
  const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
  await cdp.send('Page.enable', {}, sessionId);
  // Headless has no toolbar button: answer the popup's query for the active tab with the fixture tab.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source: `if (location.protocol === 'chrome-extension:') {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async () => (await query({})).filter(tab => tab.url?.startsWith(${JSON.stringify(site + '/')}));
  }`}, sessionId);
  const loaded = cdp.waitForEvent('Page.loadEventFired', (_, sid) => sid === sessionId);
  await cdp.send('Page.navigate', {url: `chrome-extension://${id}/popup.html`}, sessionId);
  await loaded;
  const evaluate = async expression => {
    const {result, exceptionDetails} = await cdp.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, sessionId);
    if (exceptionDetails) throw Error(JSON.stringify(exceptionDetails));
    return result.value;
  };
  for (let i = 0; await evaluate('document.querySelector("#tools").hidden'); i++) {
    if (i > 100) throw Error('Popup tools not shown: ' + await evaluate('document.body.innerText'));
    await delay(50);
  }
  const disabled = await evaluate(`document.querySelector(${JSON.stringify(button)}).disabled`);
  if (!disabled) await evaluate(`document.querySelector(${JSON.stringify(button)}).click()`);
  // The popup closes itself once the picker runs.
  await delay(300);
  await cdp.send('Target.closeTarget', {targetId}).catch(() => {});
  return {disabled};
}

/** The extension's id; read once, before any test page is open (it navigates the tab). */
let cachedId;
async function extensionId(ctl) {
  cachedId ??= await ctl.extensionId();
  return cachedId;
}

async function waitForStates(ctl, expected, label) {
  let actual;
  for (const started = performance.now(); performance.now() - started < 5000; await delay(100)) {
    actual = await ctl.evaluate('window.states()');
    if (Object.entries(expected).every(([name, state]) => actual[name] === state)) {
      console.log('PASS', label);
      return;
    }
  }
  assert.fail(`${label}: ${JSON.stringify(actual)}`);
}

async function loadPage(ctl, site) {
  await ctl.navigate(site + '/');
  await ctl.waitFor('typeof window.states === "function"');
}

async function openOptions(ctl) {
  await ctl.navigate(`chrome-extension://${await extensionId(ctl)}/options.html`);
  await ctl.waitFor("document.querySelector('#hiding li')");
}

async function main() {
  const work = await mkdtemp(join(os.tmpdir(), 'quietpage-picker-'));
  const server = await startServer();
  const {site} = server;
  let ctl;
  try {
    const distDir = await buildFixtureExtension(work);
    ctl = createController(distDir, join(work, 'profile'));
    await ctl.start();
    const page = pageInput(ctl);
    await extensionId(ctl);

    // Temporary removal.
    await loadPage(ctl, site);
    await waitForStates(ctl, ALL_VISIBLE, 'nothing hidden before');
    await popupButton(ctl, site, '#remove-element');
    await ctl.waitFor("document.querySelector('quietpage-picker') !== null");
    assert.equal(await ctl.evaluate("getComputedStyle(document.querySelector('quietpage-picker')).display"), 'block',
      'page styles do not hide the picker');
    assert.equal(await ctl.evaluate('window.inlineStylesBlocked'), true, 'the page\'s style-src policy is enforced');
    const panel = await page.box('panel');
    assert.ok(panel.width >= 300 && panel.width <= 400, 'panel styled despite the page\'s style-src policy: ' + JSON.stringify(panel));
    await page.click(await page.center('#temporary'));
    await waitForStates(ctl, {...ALL_VISIBLE, temporary: 'hidden'}, 'temporary removal hides the clicked element');
    assert.match(await page.text('panel'), /1/, 'removed count');
    // The buttons are clicked with the mouse, so the panel must not move away from the pointer.
    const bottom = (await page.box('panel')).top;
    await page.press('move');
    const top = (await page.box('panel')).top;
    assert.ok(top < bottom, `Move panel moves it to the top (${bottom} -> ${top})`);
    await page.press('move');
    assert.equal((await page.box('panel')).top, bottom, 'and back');
    await page.press('close');
    await ctl.waitFor("document.querySelector('quietpage-picker') === null");
    assert.equal(await ctl.evaluate('window.clicks'), 0, 'the page saw no clicks while removing');
    await loadPage(ctl, site);
    await waitForStates(ctl, ALL_VISIBLE, 'a reload brings the removed element back');

    // Picking: select the text of the first ad, widen to the card, narrow back, widen again.
    await popupButton(ctl, site, '#pick-element');
    await ctl.waitFor("document.querySelector('quietpage-picker') !== null");
    await page.click(await page.center('[data-name=sponsored-1] p'));
    assert.equal(await page.selector(), 'div.sponsored-card.card > p');
    assert.match(await page.text('count'), /\b2\b/);
    await page.press('wider');
    assert.equal(await page.selector(), 'div.sponsored-card.card', 'random class names are left out');
    await page.press('narrower');
    assert.equal(await page.selector(), 'div.sponsored-card.card > p');
    await page.press('wider');
    assert.match(await page.text('count'), /\b2\b/, 'match count');
    await waitForStates(ctl, ALL_VISIBLE, 'nothing hidden before the preview');
    await page.press('preview');
    await waitForStates(ctl, {...ALL_VISIBLE, ...SPONSORED}, 'preview hides the matches');
    await page.press('preview');
    await waitForStates(ctl, ALL_VISIBLE, 'preview off');
    await page.press('save');
    for (let i = 0; !/picker\.test##div\.sponsored-card\.card/.test(await page.text('count')); i++) {
      if (i > 100) throw Error('Not saved: ' + await page.text('count'));
      await delay(50);
    }
    await waitForStates(ctl, {...ALL_VISIBLE, ...SPONSORED}, 'the saved rule applies at once');
    await ctl.waitFor("document.querySelector('quietpage-picker') === null");
    assert.equal(await ctl.evaluate('window.clicks'), 0, 'the page saw no clicks while picking');

    // Escape leaves the picker without saving.
    await popupButton(ctl, site, '#pick-element');
    await ctl.waitFor("document.querySelector('quietpage-picker') !== null");
    await page.click(await page.center('[data-name=regular]'));
    await page.press('preview');
    await waitForStates(ctl, {regular: 'hidden'}, 'preview of another element');
    await page.key('Escape', 27);
    await ctl.waitFor("document.querySelector('quietpage-picker') === null");
    await waitForStates(ctl, {...ALL_VISIBLE, ...SPONSORED}, 'Esc ends the preview and saves nothing');

    await loadPage(ctl, site);
    await waitForStates(ctl, {...ALL_VISIBLE, ...SPONSORED}, 'the rule applies after a reload');

    await setListEnabled(ctl, false);
    await loadPage(ctl, site);
    await waitForStates(ctl, {...ALL_VISIBLE, ...SPONSORED}, 'the rule applies with the list off');
    await setListEnabled(ctl, true);

    await ctl.toggle(site, true);
    await loadPage(ctl, site);
    const {disabled} = await popupButton(ctl, site, '#pick-element');
    assert.equal(disabled, true, 'no picking on a paused site');
    await delay(1000);
    await waitForStates(ctl, ALL_VISIBLE, 'the rule does not apply on the paused site');
    await ctl.toggle(site, false);
    await loadPage(ctl, site);
    await waitForStates(ctl, {...ALL_VISIBLE, ...SPONSORED}, 'the rule applies again after resuming');

    // The options page lists the rule; deleting it there ends it.
    await openOptions(ctl);
    const listed = await ctl.evaluate("[...document.querySelectorAll('#hiding li code')].map(code => code.textContent)");
    assert.deepEqual(listed, ['picker.test##div.sponsored-card.card']);
    assert.match(await ctl.evaluate("document.querySelector('#custom').value"), /^picker\.test##div\.sponsored-card\.card$/m);
    await ctl.evaluate("document.querySelector('#hiding li button').click()");
    await ctl.waitFor("document.querySelector('#hiding-status').dataset.state === 'saved'");
    assert.equal(await ctl.evaluate("document.querySelector('#custom').value.includes('##')"), false, 'removed from the box too');
    await loadPage(ctl, site);
    await delay(1000);
    await waitForStates(ctl, ALL_VISIBLE, 'deleted in the options page: no longer applied');

    // Element hiding rules typed into the options page, with per-line errors.
    await openOptions(ctl);
    await ctl.evaluate(`document.querySelector('#custom').value = ${JSON.stringify(
      ['picker.test,~other.test##.label, #temporary', 'picker.test##p::before', 'picker.test#@#.label'].join('\n'))};
      document.querySelector('#save-rules').click()`);
    await ctl.waitFor("document.querySelector('#rules-status').dataset.state === 'saved'");
    const errors = await ctl.evaluate("[...document.querySelectorAll('#rule-errors li')].map(li => li.textContent)");
    assert.equal(errors.length, 2, JSON.stringify(errors));
    assert.match(errors[0], /^Line 2: .*p::before/);
    assert.match(errors[1], /^Line 3: .*#@#/);
    await loadPage(ctl, site);
    await waitForStates(ctl, {...ALL_VISIBLE, temporary: 'hidden'}, 'a typed rule applies');
    assert.equal(await ctl.evaluate("getComputedStyle(document.querySelector('.label')).display"), 'none');
    console.log('Element picker smoke passed');
  } finally {
    await ctl?.stop();
    await server.close();
    await rm(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

await main();
