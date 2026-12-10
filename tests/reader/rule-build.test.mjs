import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function setupWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'quietpage-rule-build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['build.mjs', 'runtime', 'package.json', 'popup', 'options', 'locales', 'background.js']) {
    await cp(new URL('../../' + name, import.meta.url), join(dir, name), { recursive: true });
  }
  await mkdir(join(dir, 'rules'));
  return dir;
}

test('build CLI accepts nested arrayPath and rejects ambiguous or malformed path rules', async (t) => {
  const dir = await setupWorkspace(t);
  const site = JSON.parse(await readFile(new URL('../../rules/demo.json', import.meta.url), 'utf8'));
  delete site.arrayKey;
  const build = async (rule) => {
    await writeFile(join(dir, 'rules', 'demo.json'), JSON.stringify(rule));
    return exec(process.execPath, ['build.mjs'], { cwd: dir });
  };
  await build({ ...site, arrayPath: ['data', 'items'] });
  assert.match(await readFile(join(dir, 'dist-demo', 'demo.js'), 'utf8'), /"arrayPath":\["data","items"\]/);
  const manifest = JSON.parse(await readFile(join(dir, 'dist-demo', 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.content_scripts[0].all_frames, true);

  for (const path of [{}, { arrayPath: [] }, { arrayPath: ['data', 2] }, { arrayPath: ['items'], arrayKey: 'items' }]) {
    await assert.rejects(build({ ...site, ...path }), /Invalid rule fields/);
  }
});

test('build CLI supports JSON-only and multi-rule schemas and decouples --mode prod from --disable', async (t) => {
  const dir = await setupWorkspace(t);
  const demo = JSON.parse(await readFile(new URL('../../rules/demo.json', import.meta.url), 'utf8'));
  await writeFile(join(dir, 'rules', 'demo.json'), JSON.stringify(demo));

  // JSON-only site without thirdParty blockPath or CSS hideClass
  await writeFile(
    join(dir, 'rules', 'feed_only.json'),
    JSON.stringify({
      id: 'feed_only',
      origin: 'https://feed.example',
      jsonRules: [
        { path: '/api/v1/feed', arrayPath: ['data', 'items'], field: 'slotType', equals: 'Promoted' },
        { path: '/api/v1/search', arrayKey: 'results', field: 'ad', equals: 'true' },
      ],
    }),
  );

  // Demo mode includes both demo and feed_only
  await exec(process.execPath, ['build.mjs', '--mode', 'demo'], { cwd: dir });
  const demoManifest = JSON.parse(await readFile(join(dir, 'dist-demo', 'manifest.json'), 'utf8'));
  assert.deepEqual(
    demoManifest.content_scripts.map((cs) => cs.matches[0]),
    ['http://filter-demo.localhost/*', 'https://feed.example/*'],
  );
  const feedCs = demoManifest.content_scripts[1];
  assert.deepEqual(feedCs, {
    matches: ['https://feed.example/*'],
    all_frames: true,
    run_at: 'document_start',
    world: 'MAIN',
    js: ['feed_only.js'],
  });
  await assert.rejects(stat(join(dir, 'dist-demo', 'feed_only.css')));
  await assert.rejects(stat(join(dir, 'dist-demo', 'feed_only.json')));

  // Prod mode automatically excludes demo rule without needing --disable demo, while respecting --disable feed_only
  await mkdir(join(dir, 'dist', '_metadata'), { recursive: true });
  await writeFile(join(dir, 'dist', 'stale.js'), '// stale');
  await exec(process.execPath, ['build.mjs', '--mode', 'prod', '--disable', 'feed_only'], { cwd: dir });
  const prodManifest = JSON.parse(await readFile(join(dir, 'dist', 'manifest.json'), 'utf8'));
  assert.equal(prodManifest.content_scripts, undefined);
  await assert.rejects(stat(join(dir, 'dist', 'stale.js')));
  assert.equal((await stat(join(dir, 'dist', '_metadata'))).isDirectory(), true);

  // Reject empty-capability rule and unsafe CSS selector injection
  await writeFile(
    join(dir, 'rules', 'bad.json'),
    JSON.stringify({ id: 'bad', origin: 'https://bad.example' }),
  );
  await assert.rejects(exec(process.execPath, ['build.mjs', '--mode', 'demo'], { cwd: dir }), /Invalid rule fields/);

  await writeFile(
    join(dir, 'rules', 'bad.json'),
    JSON.stringify({ id: 'bad', origin: 'https://bad.example', hideSelectors: ['.ad { color: red }'] }),
  );
  await assert.rejects(exec(process.execPath, ['build.mjs', '--mode', 'demo'], { cwd: dir }), /Invalid rule fields/);
});

test('build CLI --mode prod wires dynamic scripting only when non-demo JS/CSS sites are enabled', async (t) => {
  const dir = await setupWorkspace(t);
  const demo = JSON.parse(await readFile(new URL('../../rules/demo.json', import.meta.url), 'utf8'));
  await writeFile(join(dir, 'rules', 'demo.json'), JSON.stringify(demo));

  // 1. Block-only site in prod must not add scripting, background, or host_permissions
  await writeFile(
    join(dir, 'rules', 'block_only.json'),
    JSON.stringify({
      id: 'block_only',
      origin: 'https://block.example',
      blockRules: [{ domains: ['ads.example'], resourceTypes: ['image'] }],
    }),
  );
  await exec(process.execPath, ['build.mjs', '--mode', 'prod'], { cwd: dir });
  const blockOnlyManifest = JSON.parse(await readFile(join(dir, 'dist', 'manifest.json'), 'utf8'));
  assert.deepEqual(blockOnlyManifest.permissions, ['declarativeNetRequest']);
  assert.equal(blockOnlyManifest.background, undefined);
  assert.equal(blockOnlyManifest.host_permissions, undefined);
  assert.equal(blockOnlyManifest.content_scripts, undefined);
  await assert.rejects(stat(join(dir, 'dist', 'background.js')));
  await assert.rejects(stat(join(dir, 'dist', 'pause-sync.js')));

  // 2. Enabled JS+CSS and CSS-only sites in prod wire background + pause-sync + host_permissions (no static content_scripts)
  await writeFile(
    join(dir, 'rules', 'alpha.json'),
    JSON.stringify({
      id: 'alpha',
      origin: 'https://alpha.example',
      jsonRules: [{ path: '/feed.json', arrayPath: ['items'], field: 'type', equals: 'ad' }],
      hideSelectors: ['.ad-slot'],
    }),
  );
  await writeFile(
    join(dir, 'rules', 'beta.json'),
    JSON.stringify({
      id: 'beta',
      origin: 'http://beta.example',
      hideClass: 'promo-box',
    }),
  );
  await exec(process.execPath, ['build.mjs', '--mode', 'prod'], { cwd: dir });
  const prodManifest = JSON.parse(await readFile(join(dir, 'dist', 'manifest.json'), 'utf8'));
  assert.equal(prodManifest.content_scripts, undefined);
  assert.deepEqual(prodManifest.permissions, ['declarativeNetRequest', 'storage', 'scripting']);
  assert.deepEqual(prodManifest.host_permissions, ['http://beta.example/*', 'https://alpha.example/*']);
  assert.equal(prodManifest.background?.type, 'module');
  assert.match(prodManifest.background?.service_worker || '', /^background\.js\?v=[0-9a-f]{8}$/);

  const runtimeFiles = ['background.js', 'pause-sync.js', 'settings.js', 'custom-rules.js', 'lists.js', 'cosmetic.js'];
  const runtimeBytes = (await Promise.all(runtimeFiles.map(name => stat(join(dir, 'dist', name)))))
    .reduce((sum, info) => sum + info.size, 0);
  assert.ok(runtimeBytes <= 65536, `background modules exceeded 64 KiB: ${runtimeBytes}`);
  assert.equal(prodManifest.action, undefined, 'no popup without block lists');
  const syncCode = await readFile(join(dir, 'dist', 'pause-sync.js'), 'utf8');
  assert.match(syncCode, /"id":"alpha"/);
  assert.match(syncCode, /"js":"alpha\.js"/);
  assert.match(syncCode, /"css":"alpha\.css"/);
  assert.match(syncCode, /"id":"beta"/);
  assert.match(syncCode, /"css":"beta\.css"/);
  assert.doesNotMatch(syncCode, /block_only/);

  // 3. --mode prod with --domains adds the popup, options page and translations
  const tempDomains = join(dir, 'domains.txt');
  const tempOut = join(dir, 'dist-with-domains');
  await writeFile(tempDomains, 'ads.example\n');
  const repoRoot = new URL('../../', import.meta.url);
  await exec(
    process.execPath,
    ['build.mjs', '--mode', 'prod', '--rules-dir', join(dir, 'rules'), '--domains', tempDomains, '--out', tempOut],
    { cwd: repoRoot },
  );
  const fullProdManifest = JSON.parse(await readFile(join(tempOut, 'manifest.json'), 'utf8'));
  assert.equal(fullProdManifest.content_scripts, undefined);
  assert.deepEqual(fullProdManifest.permissions, ['declarativeNetRequest', 'activeTab', 'storage', 'scripting']);
  assert.deepEqual(fullProdManifest.host_permissions, ['http://beta.example/*', 'https://alpha.example/*']);
  assert.equal(fullProdManifest.background?.type, 'module');
  assert.match(fullProdManifest.background?.service_worker || '', /^background\.js\?v=[0-9a-f]{8}$/);
  assert.deepEqual(fullProdManifest.options_ui, { page: 'options.html', open_in_tab: true });
  assert.equal(fullProdManifest.default_locale, 'en');
  const [popupHtmlStat, popupJsStat] = await Promise.all([
    stat(join(tempOut, 'popup.html')),
    stat(join(tempOut, 'popup.js')),
  ]);
  assert.ok(popupHtmlStat.size + popupJsStat.size <= 12288, `popup exceeded 12 KiB: ${popupHtmlStat.size + popupJsStat.size}`);
  for (const locale of ['en', 'zh_CN']) await stat(join(tempOut, '_locales', locale, 'messages.json'));

  // 4. --mode demo keeps static content_scripts unchanged
  await exec(process.execPath, ['build.mjs', '--mode', 'demo'], { cwd: dir });
  const demoManifest = JSON.parse(await readFile(join(dir, 'dist-demo', 'manifest.json'), 'utf8'));
  assert.ok(Array.isArray(demoManifest.content_scripts) && demoManifest.content_scripts.length >= 2);
  assert.equal(demoManifest.background, undefined);
  assert.equal(demoManifest.host_permissions, undefined);
});

test('build CLI produces byte-identical LF outputs regardless of CRLF or LF source files without rewriting rule JSON', async (t) => {
  const lfDir = await setupWorkspace(t);
  const crlfDir = await setupWorkspace(t);
  const repoRoot = new URL('../../', import.meta.url);

  for (const dir of [lfDir, crlfDir]) {
    for (const item of ['Cargo.toml', 'Cargo.lock', 'crates']) {
      await cp(new URL('../../' + item, import.meta.url), join(dir, item), { recursive: true });
    }
    await cp(new URL('../../rules/msn.json', import.meta.url), join(dir, 'rules', 'msn.json'));
    await writeFile(
      join(dir, 'rules', 'literal.json'),
      JSON.stringify({
        id: 'literal_site',
        origin: 'https://literal.example',
        jsonRules: [
          {
            path: '/api/feed',
            arrayPath: ['items'],
            field: 'marker',
            equals: 'keep\r\nexact',
          },
        ],
      }),
    );
  }

  const textSources = [
    'background.js',
    'popup/popup.html',
    'popup/popup.js',
    'options/options.html',
    'options/options.js',
    'runtime/reader.js',
    'runtime/pause-sync.js',
    'runtime/settings.js',
    'runtime/custom-rules.js',
    'runtime/lists.js',
    'runtime/i18n.js',
    'runtime/cleaners/json-cleaner.js',
    'runtime/cleaners/shadow-card-filter.js',
  ];

  for (const rel of textSources) {
    const lfText = (await readFile(join(lfDir, rel), 'utf8')).replaceAll('\r\n', '\n');
    await writeFile(join(lfDir, rel), lfText, 'utf8');
    await writeFile(join(crlfDir, rel), lfText.replaceAll('\n', '\r\n'), 'utf8');
  }

  const domainsLf = join(lfDir, 'domains.txt');
  const domainsCrlf = join(crlfDir, 'domains.txt');
  await writeFile(domainsLf, '#TOTAL_LINES=1\nads.example\n', 'utf8');
  await writeFile(domainsCrlf, '#TOTAL_LINES=1\r\nads.example\r\n', 'utf8');

  const env = {
    ...process.env,
    CARGO_NET_OFFLINE: 'true',
    CARGO_TARGET_DIR: fileURLToPath(new URL('../../target', import.meta.url)),
  };
  await exec(
    process.execPath,
    ['build.mjs', '--mode', 'prod', '--domains', domainsLf, '--out', join(lfDir, 'dist')],
    { cwd: lfDir, env },
  );
  await exec(
    process.execPath,
    ['build.mjs', '--mode', 'prod', '--domains', domainsCrlf, '--out', join(crlfDir, 'dist')],
    { cwd: crlfDir, env },
  );

  for (const file of [
    'anti_ad.json',
    'background.js',
    'cosmetic.js',
    'custom-rules.js',
    'i18n.js',
    'lists.js',
    'literal_site.js',
    'manifest.json',
    'msn.js',
    'options.html',
    'options.js',
    'pause-sync.js',
    'popup.html',
    'popup.js',
    'settings.js',
  ]) {
    const a = await readFile(join(lfDir, 'dist', file));
    const b = await readFile(join(crlfDir, 'dist', file));
    assert.deepEqual(a, b, `Built file ${file} differed between LF and CRLF checkouts`);
    assert.equal(a.includes(Buffer.from('\r\n')), false, `Built file ${file} should not contain raw CRLF`);
  }

  const literalJs = await readFile(join(crlfDir, 'dist', 'literal_site.js'), 'utf8');
  assert.match(literalJs, /"equals":"keep\\r\\nexact"/);
});
