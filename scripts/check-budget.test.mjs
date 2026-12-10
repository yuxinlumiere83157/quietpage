import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { firefoxManifest } from '../build.mjs';
import { STRICT_WEB_ACCESSIBLE_RESOURCES, checkBudget, cosmeticDataErrors, firefoxManifestErrors, isHideSelector } from './check-budget.mjs';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL('./check-budget.mjs', import.meta.url));

async function withTempDist(files, fn) {
  const dir = await mkdtemp(resolve(tmpdir(), 'quietpage-budget-test-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      const body = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
      await mkdir(dirname(resolve(dir, name)), { recursive: true });
      await writeFile(resolve(dir, name), body);
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const baseManifest = {
  manifest_version: 3,
  name: 'Quietpage',
  version: '0.2.0',
  minimum_chrome_version: '111',
  permissions: ['declarativeNetRequest'],
  declarative_net_request: {
    rule_resources: [{ id: 'anti_ad', enabled: true, path: 'anti_ad.json' }],
  },
};

/** Background worker modules, required with site scripts or the popup. */
const runtimeFiles = {
  'background.js': "import './settings.js';",
  'pause-sync.js': 'export {};',
  'settings.js': "import './pause-sync.js';",
  'custom-rules.js': 'export {};',
  'selector.js': 'export {};',
  'lists.js': 'export const LISTS = [];',
  'cosmetic.js': 'export {};',
  'strict.js': 'export {};',
};
/** Popup, options page and translations. */
const uiFiles = {
  'popup.html': '<script type="module" src="popup.js"></script>',
  'popup.js': '// popup',
  'options.html': '<script type="module" src="options.js"></script>',
  'options.js': '// options',
  'i18n.js': 'export {};',
  '_locales/en/messages.json': { actionTitle: { message: 'Quietpage' } },
  '_locales/zh_CN/messages.json': { actionTitle: { message: 'Quietpage' } },
};
const uiManifest = {
  default_locale: 'en',
  action: { default_popup: 'popup.html', default_title: '__MSG_actionTitle__' },
  options_ui: { page: 'options.html', open_in_tab: true },
  background: { service_worker: 'background.js', type: 'module' },
};

const baseRules = [
  {
    id: 1,
    action: { type: 'block' },
    condition: { domainType: 'thirdParty', requestDomains: ['ad1.example', 'ad2.example'] },
  },
  {
    id: 2,
    action: { type: 'block' },
    condition: { domainType: 'thirdParty', requestDomains: ['ad2.example', 'tracker.example'] },
  },
];

describe('checkBudget', () => {
  it('passes for a valid zero-JS/CSS/background production bundle and reports metrics', async () => {
    await withTempDist({ 'manifest.json': baseManifest, 'anti_ad.json': baseRules }, async (dir) => {
      const result = await checkBudget(dir);
      assert.equal(result.ok, true);
      assert.deepEqual(result.errors, []);
      assert.equal(result.metrics.files, 2);
      assert.ok(result.metrics.bytes > 0);
      assert.equal(result.metrics.rules, 2);
      assert.equal(result.metrics.blockRules, 2);
      assert.equal(result.metrics.allowRules, 0);
      assert.equal(result.metrics.requestDomains, 3);
      assert.equal(result.metrics.jsFiles, 0);
      assert.equal(result.metrics.cssFiles, 0);
      assert.equal(result.metrics.backgroundEntries, 0);

      const emptyRules = resolve(dir, 'rules');
      await mkdir(emptyRules);
      const { stdout } = await execFileAsync(process.execPath, [scriptPath, dir, '--rules-dir', emptyRules]);
      assert.match(stdout, /files: 2/);
      assert.match(stdout, /rules: 2 \(block: 2, allow: 0\)/);
      assert.match(stdout, /requestDomains: 3/);
    });
  });

  it('excludes Chromium DNR indexes but detects unexpected neighbors', async () => {
    await withTempDist({ 'manifest.json': baseManifest, 'anti_ad.json': baseRules }, async (dir) => {
      const cache = resolve(dir, '_metadata/generated_indexed_rulesets');
      await mkdir(cache, { recursive: true });
      await writeFile(resolve(cache, '_ruleset1'), 'index');
      const indexed = await checkBudget(dir);
      assert.equal(indexed.ok, true);
      assert.equal(indexed.metrics.files, 2);
      await writeFile(resolve(cache, '_ruleset1.js'), '');
      assert.equal((await checkBudget(dir)).ok, false);
    });
  });

  it('fails with non-zero exit code when extra scripts or CSS files exist', async () => {
    await withTempDist(
      {
        'manifest.json': baseManifest,
        'anti_ad.json': baseRules,
        'injected.js': 'console.log("extra");',
        'hide.css': '.ad { display: none; }',
      },
      async (dir) => {
        const result = await checkBudget(dir);
        assert.equal(result.ok, false);
        assert.equal(result.metrics.jsFiles, 1);
        assert.equal(result.metrics.cssFiles, 1);
        assert.ok(result.errors.some((e) => e.includes('injected.js')));
        assert.ok(result.errors.some((e) => e.includes('hide.css')));

        await assert.rejects(execFileAsync(process.execPath, [scriptPath, dir]), (err) => err.code === 1);
      },
    );
  });

  it('allows the popup and options page with their runtime and rejects missing or oversized parts', async () => {
    const manifest = { ...baseManifest, ...uiManifest, permissions: ['declarativeNetRequest', 'activeTab', 'storage'] };
    await withTempDist({ 'manifest.json': manifest, 'anti_ad.json': baseRules, ...runtimeFiles, ...uiFiles }, async dir => {
      const result = await checkBudget(dir);
      assert.deepEqual(result.errors, []);
      assert.equal(result.metrics.backgroundEntries, 1);

      const failsWith = async (pattern) => {
        const { ok, errors } = await checkBudget(dir);
        assert.equal(ok, false);
        assert.ok(errors.some(e => pattern.test(e)), errors.join('; '));
      };
      await writeFile(resolve(dir, 'popup.js'), ' '.repeat(12289));
      await failsWith(/Popup exceeds 12 KiB/);
      await writeFile(resolve(dir, 'popup.js'), '// popup');
      await writeFile(resolve(dir, 'options.js'), ' '.repeat(16385));
      await failsWith(/Options page exceeds 16 KiB/);
      await writeFile(resolve(dir, 'options.js'), '// options');
      await rm(resolve(dir, 'i18n.js'));
      await failsWith(/Missing popup or options file: i18n\.js/);
      await writeFile(resolve(dir, 'i18n.js'), 'export {};');

      await writeFile(resolve(dir, '_locales/zh_CN/messages.json'), '{}');
      await failsWith(/Locale zh_CN does not have the same messages as en/);
      await writeFile(resolve(dir, '_locales/zh_CN/messages.json'), JSON.stringify(uiFiles['_locales/en/messages.json']));
      const write = value => writeFile(resolve(dir, 'manifest.json'), JSON.stringify(value));
      await write({ ...manifest, description: '__MSG_missing__' });
      await failsWith(/undefined message: missing/);
      await write({ ...manifest, options_ui: { page: 'options.html' } });
      await failsWith(/options_ui/);
      await write({ ...manifest, permissions: ['declarativeNetRequest', 'activeTab'] });
      await failsWith(/requires the storage permission/);
      await write({ ...manifest, background: undefined });
      await failsWith(/manifest\.background/);
      await write(manifest);
      assert.equal((await checkBudget(dir)).ok, true);
    });
  });

  it('fails when a declared DNR resource file is missing', async () => {
    await withTempDist({ 'manifest.json': baseManifest }, async (dir) => {
      const result = await checkBudget(dir);
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('Missing DNR resource file on disk: anti_ad.json')));

      await assert.rejects(execFileAsync(process.execPath, [scriptPath, dir]), (err) => err.code === 1);
    });
  });

  it('fails on permission expansion or background/content_scripts entries', async () => {
    const expandedManifest = {
      ...baseManifest,
      permissions: ['declarativeNetRequest', 'tabs'],
      host_permissions: ['<all_urls>'],
      background: { service_worker: 'bg.js' },
      content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'] }],
    };

    await withTempDist({ 'manifest.json': expandedManifest, 'anti_ad.json': baseRules }, async (dir) => {
      const result = await checkBudget(dir);
      assert.equal(result.ok, false);
      assert.equal(result.metrics.backgroundEntries, 1);
      assert.ok(result.errors.some((e) => e.includes('Permission expansion not allowed: tabs')));
      assert.ok(result.errors.some((e) => e.includes('host_permissions')));
      assert.ok(result.errors.some((e) => e.includes('Background entry is not allowed')));
      assert.ok(result.errors.some((e) => e.includes('content_scripts')));
    });
  });

  it('fails when target directory or manifest.json is missing', async () => {
    const missingDir = resolve(tmpdir(), 'quietpage-nonexistent-' + Date.now());
    const missingResult = await checkBudget(missingDir);
    assert.equal(missingResult.ok, false);
    assert.ok(missingResult.errors.some((e) => e.includes('does not exist')));

    await withTempDist({ 'anti_ad.json': baseRules }, async (dir) => {
      const noManifest = await checkBudget(dir);
      assert.equal(noManifest.ok, false);
      assert.ok(noManifest.errors.some((e) => e.includes('manifest.json')));
    });
  });

  it('passes for enabled production sites (JS+CSS, CSS-only, DNR-only) and reports accurate metrics', async () => {
    const dnrOnlySite = {
      id: 'gamma',
      origin: 'https://gamma.example',
      hasJs: false,
      hasCss: false,
      hasDnr: true,
    };
    const gammaRules = [
      {
        id: 1,
        action: { type: 'block' },
        condition: { domainType: 'thirdParty', requestDomains: ['gamma-ad.example'] },
      },
    ];

    // State A with a DNR-only site: no scripting/background/host_permissions allowed, gamma.json required
    const dnrOnlyManifest = {
      ...baseManifest,
      declarative_net_request: {
        rule_resources: [
          { id: 'anti_ad', enabled: true, path: 'anti_ad.json' },
          { id: 'gamma', enabled: true, path: 'gamma.json' },
        ],
      },
    };
    await withTempDist(
      { 'manifest.json': dnrOnlyManifest, 'anti_ad.json': baseRules, 'gamma.json': gammaRules },
      async (dir) => {
        const okResult = await checkBudget(dir, { sites: [dnrOnlySite] });
        assert.equal(okResult.ok, true);
        assert.deepEqual(okResult.errors, []);
        assert.equal(okResult.metrics.files, 3);
        assert.equal(okResult.metrics.rules, 3);
        assert.equal(okResult.metrics.requestDomains, 4);
        assert.equal(okResult.metrics.jsFiles, 0);
        assert.equal(okResult.metrics.cssFiles, 0);
        assert.equal(okResult.metrics.backgroundEntries, 0);
      },
    );

    // State A rejects missing <id>.json in rule_resources when hasDnr is true
    await withTempDist(
      { 'manifest.json': baseManifest, 'anti_ad.json': baseRules },
      async (dir) => {
        const missingDnr = await checkBudget(dir, { sites: [dnrOnlySite] });
        assert.equal(missingDnr.ok, false);
        assert.ok(missingDnr.errors.some((e) => e.includes('gamma.json')));
      },
    );

    // State B with multiple sites: JS+CSS+DNR, CSS-only, and DNR-only
    const multiSites = [
      { id: 'alpha', origin: 'https://alpha.example', hasJs: true, hasCss: true, hasDnr: true },
      { id: 'beta', origin: 'https://beta.example', hasJs: false, hasCss: true, hasDnr: false },
      dnrOnlySite,
    ];
    const alphaRules = [
      {
        id: 1,
        action: { type: 'block' },
        condition: { domainType: 'thirdParty', requestDomains: ['alpha-ad.example'] },
      },
    ];
    const scriptedManifest = {
      ...baseManifest,
      ...uiManifest,
      permissions: ['declarativeNetRequest', 'activeTab', 'storage', 'scripting'],
      host_permissions: ['https://beta.example/*', 'https://alpha.example/*'],
      declarative_net_request: {
        rule_resources: [
          { id: 'anti_ad', enabled: true, path: 'anti_ad.json' },
          { id: 'alpha', enabled: true, path: 'alpha.json' },
          { id: 'gamma', enabled: true, path: 'gamma.json' },
        ],
      },
    };

    await withTempDist(
      {
        'manifest.json': scriptedManifest,
        'anti_ad.json': baseRules,
        'alpha.json': alphaRules,
        'gamma.json': gammaRules,
        ...runtimeFiles,
        ...uiFiles,
        'alpha.js': '// alpha reader',
        'alpha.css': '.ad { display: none !important; }\n',
        'beta.css': '.promo { display: none !important; }\n',
      },
      async (dir) => {
        const result = await checkBudget(dir, { sites: multiSites });
        assert.equal(result.ok, true);
        assert.deepEqual(result.errors, []);
        assert.equal(result.metrics.files, 22);
        assert.equal(result.metrics.rules, 4);
        assert.equal(result.metrics.requestDomains, 5);
        assert.equal(result.metrics.jsFiles, 12);
        assert.equal(result.metrics.cssFiles, 2);
        assert.equal(result.metrics.backgroundEntries, 1);

        // content_scripts remains forbidden in State B
        const withContentScripts = {
          ...scriptedManifest,
          content_scripts: [{ matches: ['https://alpha.example/*'], js: ['alpha.js'] }],
        };
        await writeFile(resolve(dir, 'manifest.json'), JSON.stringify(withContentScripts, null, 2));
        const rejected = await checkBudget(dir, { sites: multiSites });
        assert.equal(rejected.ok, false);
        assert.ok(rejected.errors.some((e) => e.includes('content_scripts')));
      },
    );
  });

  it('rejects wildcard or unauthorized host_permissions in State B', async () => {
    const sites = [
      { id: 'alpha', origin: 'https://alpha.example', hasJs: true, hasCss: false, hasDnr: false },
    ];
    const baseStateB = {
      ...baseManifest,
      permissions: ['declarativeNetRequest', 'scripting'],
      background: { service_worker: 'background.js', type: 'module' },
    };
    const stateBFiles = {
      'anti_ad.json': baseRules,
      'background.js': "import './pause-sync.js';",
      'pause-sync.js': 'export {};',
      'alpha.js': '// alpha',
    };

    const badHostPermCases = [
      ['<all_urls>'],
      ['*://*/*'],
      ['http://*/*'],
      ['https://*/*'],
      ['https://*.alpha.example/*'],
      ['https://alpha.example/*', 'https://evil.example/*'],
      ['https://alpha.example'],
      [],
    ];

    for (const host_permissions of badHostPermCases) {
      await withTempDist(
        { ...stateBFiles, 'manifest.json': { ...baseStateB, host_permissions } },
        async (dir) => {
          const result = await checkBudget(dir, { sites });
          assert.equal(result.ok, false, `Expected failure for host_permissions=${JSON.stringify(host_permissions)}`);
          assert.ok(result.errors.some((e) => e.includes('host_permissions')));
        },
      );
    }
  });

  it('rejects scripting, background, or pause-sync.js when no JS/CSS sites are enabled', async () => {
    const dnrOnlySites = [
      { id: 'gamma', origin: 'https://gamma.example', hasJs: false, hasCss: false, hasDnr: true },
    ];
    const leakyManifest = {
      ...baseManifest,
      permissions: ['declarativeNetRequest', 'scripting'],
      host_permissions: ['https://gamma.example/*'],
      background: { service_worker: 'background.js', type: 'module' },
      declarative_net_request: {
        rule_resources: [
          { id: 'anti_ad', enabled: true, path: 'anti_ad.json' },
          { id: 'gamma', enabled: true, path: 'gamma.json' },
        ],
      },
    };

    await withTempDist(
      {
        'manifest.json': leakyManifest,
        'anti_ad.json': baseRules,
        'gamma.json': [],
        'background.js': '// should not exist',
        'pause-sync.js': '// should not exist',
      },
      async (dir) => {
        const result = await checkBudget(dir, { sites: dnrOnlySites });
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes('Permission expansion not allowed: scripting')));
        assert.ok(result.errors.some((e) => e.includes('Background entry is not allowed')));
        assert.ok(result.errors.some((e) => e.includes('host_permissions')));
        assert.ok(result.errors.some((e) => e.includes('background.js')));
        assert.ok(result.errors.some((e) => e.includes('pause-sync.js')));
      },
    );
  });

  it('enforces 64 KiB background budget, 16 KiB per-site asset budget, and exact background shape', async () => {
    const sites = [
      { id: 'alpha', origin: 'https://alpha.example', hasJs: true, hasCss: true, hasDnr: false },
    ];
    const manifest = {
      ...baseManifest,
      permissions: ['declarativeNetRequest', 'storage', 'scripting'],
      host_permissions: ['https://alpha.example/*'],
      background: { service_worker: 'background.js', type: 'module' },
    };

    await withTempDist(
      {
        'manifest.json': manifest,
        'anti_ad.json': baseRules,
        'background.js': 'a'.repeat(8192),
        'pause-sync.js': 'b'.repeat(4096),
        'settings.js': 'e'.repeat(8192),
        'custom-rules.js': 'f'.repeat(8192),
        'selector.js': 'h'.repeat(32768),
        'lists.js': 'g'.repeat(4096),
        'cosmetic.js': '',
        'strict.js': '',
        'alpha.js': 'c'.repeat(16384),
        'alpha.css': 'd'.repeat(16384),
      },
      async (dir) => {
        // Exact boundary passes
        assert.equal((await checkBudget(dir, { sites })).ok, true);

        // All background modules together > 64 KiB fails
        await writeFile(resolve(dir, 'pause-sync.js'), 'b'.repeat(4097));
        let res = await checkBudget(dir, { sites });
        assert.equal(res.ok, false);
        assert.ok(res.errors.some((e) => e.includes('64 KiB')));
        await writeFile(resolve(dir, 'pause-sync.js'), 'b'.repeat(4096));

        // Site .js > 16 KiB fails
        await writeFile(resolve(dir, 'alpha.js'), 'c'.repeat(16385));
        res = await checkBudget(dir, { sites });
        assert.equal(res.ok, false);
        assert.ok(res.errors.some((e) => e.includes('alpha.js') && e.includes('16 KiB')));
        await writeFile(resolve(dir, 'alpha.js'), 'c'.repeat(16384));

        // Site .css > 16 KiB fails
        await writeFile(resolve(dir, 'alpha.css'), 'd'.repeat(16385));
        res = await checkBudget(dir, { sites });
        assert.equal(res.ok, false);
        assert.ok(res.errors.some((e) => e.includes('alpha.css') && e.includes('16 KiB')));
        await writeFile(resolve(dir, 'alpha.css'), 'd'.repeat(16384));

        // Content-hashed module background.js?v=<8hex> passes; malformed query or wrong shape fails
        await writeFile(
          resolve(dir, 'manifest.json'),
          JSON.stringify({ ...manifest, background: { service_worker: 'background.js?v=5c376f38', type: 'module' } }, null, 2),
        );
        res = await checkBudget(dir, { sites });
        assert.equal(res.ok, true, `unexpected errors: ${res.errors.join('; ')}`);

        await writeFile(
          resolve(dir, 'manifest.json'),
          JSON.stringify({ ...manifest, background: { service_worker: 'background.js?v=bad', type: 'module' } }, null, 2),
        );
        res = await checkBudget(dir, { sites });
        assert.equal(res.ok, false);
        assert.ok(res.errors.some((e) => e.includes('manifest.background')));

        await writeFile(
          resolve(dir, 'manifest.json'),
          JSON.stringify({ ...manifest, background: { service_worker: 'background.js' } }, null, 2),
        );
        res = await checkBudget(dir, { sites });
        assert.equal(res.ok, false);
        assert.ok(res.errors.some((e) => e.includes('manifest.background')));
      },
    );
  });

  it('supports CLI --rules-dir and --disable flags while automatically ignoring demo.json', async () => {
    const rulesFiles = {
      'demo.json': {
        id: 'demo',
        origin: 'http://filter-demo.localhost',
        thirdParty: '127.0.0.1',
        blockPath: '/sponsor.gif',
        jsonPath: '/feed.json',
        arrayKey: 'items',
        itemKey: 'type',
        itemValue: 'ad',
        hideClass: 'filter-lab-card',
      },
      'news.json': {
        id: 'news',
        origin: 'https://news.example',
        jsonRules: [{ path: '/api/feed', arrayKey: 'items', field: 'ad', equals: true }],
        hideSelectors: ['.sponsored-card'],
        blockRules: [{ domains: ['ads.news.example'], resourceTypes: ['image'] }],
      },
      'blog.json': {
        id: 'blog',
        origin: 'https://blog.example',
        hideClass: 'promo-banner',
      },
    };

    await withTempDist(rulesFiles, async (rulesDir) => {
      // 1) Both news and blog enabled (demo ignored automatically)
      const fullManifest = {
        ...baseManifest,
        permissions: ['declarativeNetRequest', 'storage', 'scripting'],
        host_permissions: ['https://news.example/*', 'https://blog.example/*'],
        background: { service_worker: 'background.js', type: 'module' },
        declarative_net_request: {
          rule_resources: [
            { id: 'anti_ad', enabled: true, path: 'anti_ad.json' },
            { id: 'news', enabled: true, path: 'news.json' },
          ],
        },
      };
      await withTempDist(
        {
          'manifest.json': fullManifest,
          'anti_ad.json': baseRules,
          'news.json': [
            {
              id: 1,
              action: { type: 'block' },
              condition: { domainType: 'thirdParty', requestDomains: ['ads.news.example'] },
            },
          ],
          ...runtimeFiles,
          'news.js': '// news cleaner',
          'news.css': '.sponsored-card { display: none !important; }\n',
          'blog.css': '.promo-banner { display: none !important; }\n',
        },
        async (distDir) => {
          const { stdout } = await execFileAsync(process.execPath, [
            scriptPath,
            distDir,
            '--rules-dir',
            rulesDir,
          ]);
          assert.match(stdout, /files: 14/);
          assert.match(stdout, /js: 9, css: 2, background: 1/);

          // Disabling news makes news.js / news host_permission unexpected -> fails
          await assert.rejects(
            execFileAsync(process.execPath, [
              scriptPath,
              distDir,
              '--rules-dir',
              rulesDir,
              '--disable',
              'news',
            ]),
            (err) => err.code === 1,
          );
        },
      );

      // 2) Disabling both news and blog returns to State A (demo still auto-ignored)
      await withTempDist(
        { 'manifest.json': baseManifest, 'anti_ad.json': baseRules },
        async (distDir) => {
          const { stdout } = await execFileAsync(process.execPath, [
            scriptPath,
            distDir,
            '--rules-dir',
            rulesDir,
            '--disable',
            'news',
            '--disable',
            'blog',
          ]);
          assert.match(stdout, /files: 2/);
          assert.match(stdout, /js: 0, css: 0, background: 0/);
        },
      );
    });
  });

  it('counts block and allow rules separately and rejects duplicate DNR rule IDs', async () => {
    const mixedRules = [
      ...baseRules,
      {
        id: 3,
        priority: 2,
        action: { type: 'allow' },
        condition: {
          initiatorDomains: ['tokenlon.im'],
          requestDomains: ['ad1.example'],
          domainType: 'thirdParty',
          resourceTypes: ['image'],
        },
      },
    ];
    await withTempDist({ 'manifest.json': baseManifest, 'anti_ad.json': mixedRules }, async (dir) => {
      const result = await checkBudget(dir);
      assert.equal(result.ok, true);
      assert.equal(result.metrics.rules, 3);
      assert.equal(result.metrics.blockRules, 2);
      assert.equal(result.metrics.allowRules, 1);
      assert.equal(result.metrics.requestDomains, 3);

      const emptyRules = resolve(dir, 'rules');
      await mkdir(emptyRules);
      const { stdout } = await execFileAsync(process.execPath, [scriptPath, dir, '--rules-dir', emptyRules]);
      assert.match(stdout, /rules: 3 \(block: 2, allow: 1\)/);
    });

    const duplicateIdRules = [
      ...baseRules,
      {
        id: 2,
        priority: 2,
        action: { type: 'allow' },
        condition: {
          initiatorDomains: ['tokenlon.im'],
          requestDomains: ['ad1.example'],
          domainType: 'thirdParty',
          resourceTypes: ['image'],
        },
      },
    ];
    await withTempDist({ 'manifest.json': baseManifest, 'anti_ad.json': duplicateIdRules }, async (dir) => {
      const result = await checkBudget(dir);
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('Duplicate DNR rule ID 2')));
    });
  });
  describe('element hiding', () => {
    const cosmeticData = {
      generic: { ids: { ad: ['#ad'] }, classes: { banner: ['.banner'] }, other: ['[data-ad]'] },
      sites: { 'news.example': { hide: ['.promo'], allow: ['.banner'] } },
      genericHide: ['shop.example'],
      elemHide: [],
    };
    const cosmeticManifest = {
      ...baseManifest,
      ...uiManifest,
      permissions: ['declarativeNetRequest', 'activeTab', 'storage', 'scripting'],
      host_permissions: ['<all_urls>'],
    };
    const cosmeticFiles = {
      'anti_ad.json': baseRules,
      ...runtimeFiles,
      ...uiFiles,
      'cosmetic-content.js': '// content script',
      'picker.js': '// picker',
      'cosmetic/anti_ad.json': cosmeticData,
    };
    const sites = [{ id: 'alpha', origin: 'https://alpha.example', hasJs: false, hasCss: true, hasDnr: false }];

    it('allows <all_urls> and nothing else beyond the existing permissions', async () => {
      await withTempDist({ ...cosmeticFiles, 'manifest.json': cosmeticManifest, 'alpha.css': '.x{}' }, async (dir) => {
        const result = await checkBudget(dir, { sites });
        assert.deepEqual(result.errors, []);
      });
      const badCases = [
        [{ host_permissions: ['<all_urls>', 'https://alpha.example/*'] }, 'host_permissions'],
        [{ host_permissions: ['*://*/*'] }, 'host_permissions'],
        [{ host_permissions: ['https://alpha.example/*'] }, 'host_permissions'],
        [{ host_permissions: undefined }, 'host_permissions'],
        [{ permissions: [...cosmeticManifest.permissions, 'tabs'] }, 'Permission expansion not allowed: tabs'],
        [{ permissions: [...cosmeticManifest.permissions, 'webRequest'] }, 'Permission expansion not allowed: webRequest'],
        [{ optional_host_permissions: ['<all_urls>'] }, 'optional_host_permissions'],
        [{ content_scripts: [{ matches: ['<all_urls>'], js: ['cosmetic-content.js'] }] }, 'content_scripts'],
      ];
      for (const [change, message] of badCases) {
        await withTempDist({ ...cosmeticFiles, 'manifest.json': { ...cosmeticManifest, ...change }, 'alpha.css': '.x{}' }, async (dir) => {
          const result = await checkBudget(dir, { sites });
          assert.equal(result.ok, false, JSON.stringify(change));
          assert.ok(result.errors.some((e) => e.includes(message)), `${JSON.stringify(change)}: ${result.errors.join('; ')}`);
        });
      }
    });

    it('rejects <all_urls> without element hiding data', async () => {
      const { 'cosmetic-content.js': _, 'cosmetic/anti_ad.json': __, 'picker.js': ___, ...files } = cosmeticFiles;
      await withTempDist({ ...files, 'manifest.json': cosmeticManifest, 'alpha.css': '.x{}' }, async (dir) => {
        const result = await checkBudget(dir, { sites });
        assert.ok(result.errors.some((e) => e.includes('Wildcard host_permissions pattern not allowed: <all_urls>')));
      });
    });

    it('checks the data files and the content script', async () => {
      const cases = [
        [{ 'cosmetic/other.json': cosmeticData }, 'undeclared list ruleset'],
        [{ 'cosmetic/anti_ad.json': { ...cosmeticData, extra: [] } }, 'expected { generic, sites, genericHide, elemHide }'],
        [{ 'cosmetic/anti_ad.json': { ...cosmeticData, generic: { ...cosmeticData.generic, other: ['a{}b'] } } }, 'generic.other'],
        [{ 'cosmetic/anti_ad.json': '{' }, 'Invalid element hiding JSON'],
        [{ 'cosmetic-content.js': 'x'.repeat(8193) }, '8 KiB'],
        [{ 'picker.js': 'x'.repeat(24577) }, 'picker.js exceeds 24 KiB'],
        [{ 'cosmetic-extra.js': '// extra' }, 'Extra script/style/document file not allowed: cosmetic-extra.js'],
      ];
      for (const [change, message] of cases) {
        await withTempDist({ ...cosmeticFiles, ...change, 'manifest.json': cosmeticManifest }, async (dir) => {
          const result = await checkBudget(dir, {});
          assert.equal(result.ok, false);
          assert.ok(result.errors.some((e) => e.includes(message)), `${message}: ${result.errors.join('; ')}`);
        });
      }
      const { 'cosmetic/anti_ad.json': _, ...withoutData } = cosmeticFiles;
      await withTempDist({ ...withoutData, 'manifest.json': cosmeticManifest }, async (dir) => {
        assert.ok((await checkBudget(dir, {})).errors.includes('Element hiding content script without element hiding data'));
      });
    });

    it('accepts selectors whose braces are inside strings only', () => {
      for (const ok of ['.ad', '[data-click^="{\\"x"]', "a[href*='}']", '#\\31 23']) assert.equal(isHideSelector(ok), true, ok);
      for (const bad of ['', ' .ad', '.a{display:block}', '.a;b', '.a /* c */', '[x="open', '.a\n.b']) {
        assert.equal(isHideSelector(bad), false, bad);
      }
      assert.deepEqual(cosmeticDataErrors(cosmeticData), []);
      assert.deepEqual(cosmeticDataErrors({ ...cosmeticData, elemHide: ['not a host'] }), ['elemHide must be a host array']);
    });

    it('accepts wildcard sites (name.*) in site rules only', () => {
      const withSites = (sites) => cosmeticDataErrors({ ...cosmeticData, sites });
      assert.deepEqual(withSites({ 'shop.*': { hide: ['.ad'] }, 'read.shop.*': { hide: ['.ad'] } }), []);
      assert.deepEqual(withSites({ '*.shop.test': { hide: ['.ad'] } }), ['invalid site entry: *.shop.test']);
      assert.deepEqual(cosmeticDataErrors({ ...cosmeticData, elemHide: ['shop.*'] }), ['elemHide must be a host array']);
    });
  });

  describe('strict blocking', () => {
    const strictManifest = {
      ...baseManifest,
      ...uiManifest,
      permissions: ['declarativeNetRequest', 'activeTab', 'storage', 'scripting'],
      host_permissions: ['<all_urls>'],
      web_accessible_resources: STRICT_WEB_ACCESSIBLE_RESOURCES,
    };
    const strictFiles = {
      'anti_ad.json': baseRules,
      ...runtimeFiles,
      ...uiFiles,
      'blocked.html': '<script type="module" src="blocked.js"></script>',
      'blocked.js': '// warning page',
      'strict/anti_ad.json': { hosts: ['bad.example'], excluded: ['ok.bad.example'] },
    };

    it('allows the warning page, its data and <all_urls>', async () => {
      await withTempDist({ ...strictFiles, 'manifest.json': strictManifest }, async (dir) => {
        assert.deepEqual((await checkBudget(dir, {})).errors, []);
      });
    });

    it('checks the warning page, the data files and web_accessible_resources', async () => {
      const cases = [
        [{ 'strict/anti_ad.json': { hosts: [], excluded: [] } }, 'at least one host'],
        [{ 'strict/anti_ad.json': { hosts: ['Bad host'], excluded: [] } }, 'at least one host'],
        [{ 'strict/anti_ad.json': '{' }, 'Invalid strict blocking JSON'],
        [{ 'blocked.js': 'x'.repeat(8193) }, 'Warning page exceeds 8 KiB'],
        [{ 'manifest.json': { ...strictManifest, web_accessible_resources: [{ resources: ['*'], matches: ['<all_urls>'] }] } }, 'web_accessible_resources'],
      ];
      for (const [change, message] of cases) {
        await withTempDist({ ...strictFiles, 'manifest.json': strictManifest, ...change }, async (dir) => {
          const result = await checkBudget(dir, {});
          assert.equal(result.ok, false, message);
          assert.ok(result.errors.some((e) => e.includes(message)), `${message}: ${result.errors.join('; ')}`);
        });
      }
      const { 'blocked.html': _, ...withoutPage } = strictFiles;
      await withTempDist({ ...withoutPage, 'manifest.json': strictManifest }, async (dir) => {
        assert.ok((await checkBudget(dir, {})).errors.includes('Missing warning page file: blocked.html'));
      });
      const { 'strict/anti_ad.json': __, ...withoutData } = strictFiles;
      await withTempDist({ ...withoutData, 'manifest.json': strictManifest }, async (dir) => {
        assert.ok((await checkBudget(dir, {})).errors.some((e) => e.includes('Warning page without strict blocking data') || e.includes('web_accessible_resources')));
      });
    });

    it('accepts the Firefox manifest of the same build and checks its keys', async () => {
      const firefox = firefoxManifest(strictManifest);
      await withTempDist({ ...strictFiles, 'manifest.json': firefox }, async (dir) => {
        assert.deepEqual((await checkBudget(dir, {})).errors, []);
      });
      const cases = [
        [{ ...firefox, background: strictManifest.background }, "manifest.background must be { scripts: ['background.js'], type: 'module' }"],
        [{ ...firefox, minimum_chrome_version: '111' }, 'no minimum_chrome_version'],
        [{ ...strictManifest, background: firefox.background }, "manifest.background must be { service_worker: 'background.js', type: 'module' }"],
      ];
      for (const [manifest, message] of cases) {
        await withTempDist({ ...strictFiles, 'manifest.json': manifest }, async (dir) => {
          const result = await checkBudget(dir, {});
          assert.ok(result.errors.some((e) => e.includes(message)), `${message}: ${result.errors.join('; ')}`);
        });
      }
    });
  });
});

describe('Firefox manifest', () => {
  const chrome = { ...baseManifest, ...uiManifest, permissions: ['declarativeNetRequest', 'activeTab', 'storage'] };

  it('runs the background modules as an event page and adds the add-on ID', () => {
    const firefox = firefoxManifest(chrome);
    assert.equal(firefox.minimum_chrome_version, undefined);
    assert.deepEqual(firefox.background, { scripts: ['background.js'], type: 'module' });
    assert.match(firefox.browser_specific_settings.gecko.id, /^\{[0-9a-f-]{36}\}$/);
    assert.deepEqual(firefox.browser_specific_settings.gecko.data_collection_permissions, { required: ['none'] });
    assert.deepEqual(firefox.permissions, chrome.permissions, 'the same permissions');
    assert.deepEqual(firefoxManifestErrors(firefox), []);
    assert.deepEqual(firefoxManifestErrors(chrome), [], 'Chrome builds have no Firefox keys');
    assert.equal(firefoxManifest(baseManifest).background, undefined, 'no background without one in Chrome');
  });

  it('rejects incomplete Firefox keys', () => {
    const firefox = firefoxManifest(chrome);
    const gecko = firefox.browser_specific_settings.gecko;
    const cases = [
      [{ browser_specific_settings: { gecko, safari: {} } }, 'only gecko'],
      [{ browser_specific_settings: { gecko: { ...gecko, id: 'quietpage@example' } } }, 'braced UUID'],
      [{ browser_specific_settings: { gecko: { ...gecko, strict_min_version: undefined } } }, 'strict_min_version'],
      [{ browser_specific_settings: { gecko: { ...gecko, data_collection_permissions: undefined } } }, 'data_collection_permissions'],
    ];
    for (const [change, message] of cases) {
      const errors = firefoxManifestErrors({ ...firefox, ...change });
      assert.ok(errors.some((e) => e.includes(message)), `${message}: ${errors.join('; ')}`);
    }
  });
});
