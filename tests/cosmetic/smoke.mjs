// Element hiding in a real browser, offline.
//
// Builds a production extension from two fixture lists (a host list and
// tests/fixtures/cosmetic/list.txt) through build.mjs --lists, then loads
// tests/fixtures/cosmetic/page.html on several hosts and checks the computed display of every
// element with a data-name attribute, in the page and in a cross-site frame:
// - cosmetic.test: generic and site rules, exception, exclusion, elements and classes added while
//   the page loads and after it loaded;
// - generic.test ($generichide), elem.test ($elemhide) and doc.test ($document);
// - a wildcard site rule (wild.*) on wild.test and www.wild.co.uk, not on wild.example.uk;
// - cosmetic.test paused from the popup, then resumed;
// - the list switched off and on in the options page (element hiding and network rule).
//
// Usage: node tests/cosmetic/smoke.mjs   (TEST_BROWSER as for the other browser tests)
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import {realpathSync} from 'node:fs';
import {copyFile, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, promisify} from 'node:util';
import {checkBudget, loadEnabledSites} from '../../scripts/check-budget.mjs';
import {BLOCKED_HOSTS} from '../perf/lib.mjs';
import {createController} from '../pause/smoke.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const fixtureDir = join(repoRoot, 'tests', 'fixtures', 'cosmetic');
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
export const FIXTURE_RULESET = 'fixture_hide';

const PAGE_NAMES = ['class', 'id', 'attribute', 'complex', 'complex-outside', 'lookalike', 'exception', 'exclusion',
  'site', 'site-first', 'site-second', 'site-only', 'wildcard', 'procedural', 'content', 'inserted-early', 'class-change',
  'class-change-early', 'inserted'];
const FRAME_NAMES = ['frame-class', 'frame-exception', 'frame-content'];

/** Expected states: every name visible except those listed. */
function expect(names, hidden) {
  return Object.fromEntries(names.map(name => [name, hidden.includes(name) ? 'hidden' : 'visible']));
}

const FRAME_HIDES = expect(FRAME_NAMES, ['frame-class', 'frame-exception']);
/** What the generic rules hide on a site without site rules, exceptions or exclusions. */
const GENERIC_HIDDEN = ['class', 'id', 'attribute', 'complex', 'exception', 'exclusion', 'inserted-early',
  'class-change', 'class-change-early', 'inserted'];
const NOTHING_HIDDEN = {page: expect(PAGE_NAMES, []), frame: expect(FRAME_NAMES, [])};
const SCENARIOS = {
  'cosmetic.test': {
    page: expect(PAGE_NAMES, ['class', 'id', 'attribute', 'complex', 'site', 'site-first', 'site-second',
      'inserted-early', 'class-change', 'class-change-early', 'inserted']),
    frame: FRAME_HIDES,
  },
  // $generichide: only the site rule for generic.test; the frame is another site.
  'generic.test': {page: expect(PAGE_NAMES, ['site-only']), frame: FRAME_HIDES},
  // $elemhide and $document: nothing in the page.
  'elem.test': {page: expect(PAGE_NAMES, []), frame: FRAME_HIDES},
  'doc.test': {page: expect(PAGE_NAMES, []), frame: FRAME_HIDES},
  // wild.*: a one-label suffix, a known two-label suffix (co.uk), and example.uk, which is not one.
  'wild.test': {page: expect(PAGE_NAMES, [...GENERIC_HIDDEN, 'wildcard']), frame: FRAME_HIDES},
  'www.wild.co.uk': {page: expect(PAGE_NAMES, [...GENERIC_HIDDEN, 'wildcard']), frame: FRAME_HIDES},
  'wild.example.uk': {page: expect(PAGE_NAMES, GENERIC_HIDDEN), frame: FRAME_HIDES},
};

/** A production build from a host list fixture and the element hiding fixture list. */
export async function buildFixtureExtension(work) {
  await writeFile(join(work, 'domains.txt'), BLOCKED_HOSTS[0] + '\n');
  await copyFile(join(fixtureDir, 'list.txt'), join(work, 'fixture.txt'));
  const list = (id, name, output, digit) => ({
    id, name, repository: 'example/' + id, license: 'MIT', defaultEnabled: true,
    commit: digit.repeat(40), output, files: [{path: output, sha256: digit.repeat(64)}],
  });
  await writeFile(join(work, 'lists.lock.json'), JSON.stringify({lists: [
    list('anti-ad', 'Host list fixture', 'domains.txt', '0'),
    list('fixture-hide', 'Element hiding fixture', 'fixture.txt', '1'),
  ]}));
  const distDir = join(work, 'dist');
  await exec(process.execPath,
    ['build.mjs', '--mode', 'prod', '--lists', join(work, 'lists.lock.json'), '--out', distDir,
      '--report-dir', join(work, 'reports')], {cwd: repoRoot});
  const budget = await checkBudget(distDir, {sites: await loadEnabledSites(join(repoRoot, 'rules'))});
  assert.deepEqual(budget.errors, [], 'fixture build passes the budget check');
  const manifest = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  const report = JSON.parse(await readFile(join(work, 'reports', FIXTURE_RULESET + '.json'), 'utf8'));
  const skipped = report.cosmetic.sources[0].skipped;
  assert.deepEqual([skipped.procedural, skipped.scriptlet, skipped.invalidSelector], [2, 1, 1],
    'procedural, scriptlet and invalid selector counts');
  return distDir;
}

function startFixtureServer() {
  let adHits = 0;
  const files = {'/': 'page.html', '/frame': 'frame.html'};
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const {pathname} = new URL(req.url, 'http://localhost');
    if (pathname === '/ad.gif') {
      adHits++;
      res.writeHead(200, {'Content-Type': 'image/gif'});
      return res.end(GIF);
    }
    if (!files[pathname]) {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(await readFile(join(fixtureDir, files[pathname])));
  });
  return new Promise(resolveServer => server.listen(0, '127.0.0.1', () => resolveServer({
    url: host => `http://${host}:${server.address().port}/`,
    takeAdHits: () => { const hits = adHits; adHits = 0; return hits; },
    close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }),
  })));
}

/**
 * Loads the page and waits until the page and the frame show the expected states (5 s at
 * most). When nothing should be hidden, it waits a second after the page's own changes first,
 * so that a late injection would still be seen.
 */
async function check(ctl, server, host, expected, label) {
  server.takeAdHits();
  await ctl.navigate(server.url(host));
  await ctl.waitFor("document.querySelector('[data-name=inserted]') && document.querySelector('.qp-changed-ad')");
  const nothingHidden = Object.values(expected.page).every(state => state === 'visible') &&
    Object.values(expected.frame).every(state => state === 'visible');
  if (nothingHidden) await delay(1000);
  let actual;
  for (const started = performance.now(); performance.now() - started < 5000; await delay(100)) {
    await ctl.evaluate("window.frameStates = null; frames[0].postMessage('report', '*')");
    await ctl.waitFor('window.frameStates !== null');
    actual = {page: await ctl.evaluate('window.states()'), frame: await ctl.evaluate('window.frameStates')};
    if (isDeepStrictEqual(actual, expected)) break;
  }
  assert.deepEqual(actual, expected, label);
  console.log('PASS', label);
}

export async function setListEnabled(ctl, on) {
  const id = await ctl.extensionId();
  await ctl.navigate(`chrome-extension://${id}/options.html`);
  const input = `document.querySelector('#lists input[data-ruleset=${FIXTURE_RULESET}]')`;
  await ctl.waitFor(input);
  if (await ctl.evaluate(input + '.checked') !== on) {
    await ctl.evaluate(input + '.click()');
    await ctl.waitFor("document.querySelector('#lists-status').dataset.state === 'saved'");
  }
  assert.equal((await ctl.enabledRulesets()).includes(FIXTURE_RULESET), on);
}

async function main() {
  const work = await mkdtemp(join(os.tmpdir(), 'quietpage-cosmetic-'));
  const server = await startFixtureServer();
  let ctl;
  try {
    const distDir = await buildFixtureExtension(work);
    ctl = createController(distDir, join(work, 'profile'));
    await ctl.start();

    for (const [host, expected] of Object.entries(SCENARIOS)) {
      await check(ctl, server, host, expected, host);
    }
    assert.equal(server.takeAdHits(), 0, 'network rule of the list blocks the image');

    const site = server.url('cosmetic.test').slice(0, -1);
    await ctl.toggle(site, true);
    await check(ctl, server, 'cosmetic.test', NOTHING_HIDDEN, 'cosmetic.test paused: nothing hidden, frame included');
    assert.equal(server.takeAdHits(), 1, 'paused site loads the listed image');
    await check(ctl, server, 'generic.test', SCENARIOS['generic.test'], 'another site while cosmetic.test is paused');
    await ctl.toggle(site, false);
    await check(ctl, server, 'cosmetic.test', SCENARIOS['cosmetic.test'], 'cosmetic.test resumed');

    await setListEnabled(ctl, false);
    await check(ctl, server, 'cosmetic.test', NOTHING_HIDDEN, 'list off: no element hiding');
    assert.equal(server.takeAdHits(), 1, 'list off: network rule off too');
    await setListEnabled(ctl, true);
    await check(ctl, server, 'cosmetic.test', SCENARIOS['cosmetic.test'], 'list on again');
    assert.equal(server.takeAdHits(), 0, 'list on again: image blocked');
    console.log('Element hiding smoke passed');
  } finally {
    await ctl?.stop();
    await server.close();
    await rm(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
