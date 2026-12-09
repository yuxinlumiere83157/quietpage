import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { checkBudget, loadEnabledSites } from '../scripts/check-budget.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILD_SCRIPT = resolve(REPO_ROOT, 'build.mjs');
const RULES_DIR = resolve(REPO_ROOT, 'rules');

/** Two scoped image exceptions, so the tests do not depend on the repository's own file. */
const EXCEPTIONS = [
  { initiatorDomain: 'tokenlon.im', requestDomain: 'aws-v2-cdn.token.im', resourceTypes: ['image'], reason: 'Test fixture' },
  { initiatorDomain: 'faq-ru.kaiten.site', requestDomain: 'files.kaiten.ru', resourceTypes: ['image'], reason: 'Test fixture' },
];

async function writeExceptions(workDir) {
  const path = resolve(workDir, 'scoped-exceptions.json');
  await writeFile(path, JSON.stringify(EXCEPTIONS, null, 2) + '\n');
  return path;
}

function domainMatches(host, entry) {
  return host === entry || host.endsWith('.' + entry);
}

function ruleMatchesRequest(rule, { initiator, requestHost, domainType, resourceType }) {
  const cond = rule.condition ?? {};
  if (cond.domainType && cond.domainType !== domainType) return false;
  if (Array.isArray(cond.resourceTypes) && !cond.resourceTypes.includes(resourceType)) return false;
  if (
    Array.isArray(cond.requestDomains) &&
    !cond.requestDomains.some((d) => domainMatches(requestHost, d))
  ) {
    return false;
  }
  if (
    Array.isArray(cond.excludedRequestDomains) &&
    cond.excludedRequestDomains.some((d) => domainMatches(requestHost, d))
  ) {
    return false;
  }
  if (
    Array.isArray(cond.initiatorDomains) &&
    !cond.initiatorDomains.some((d) => domainMatches(initiator, d))
  ) {
    return false;
  }
  if (
    Array.isArray(cond.excludedInitiatorDomains) &&
    cond.excludedInitiatorDomains.some((d) => domainMatches(initiator, d))
  ) {
    return false;
  }
  return true;
}

/**
 * Evaluates Chrome DNR static rules (block/allow) with priority resolution.
 * Higher priority wins; on tie, `allow` overrides `block`.
 */
function evaluateStaticDnr(rules, req) {
  let best = null;
  for (const rule of rules) {
    if (!ruleMatchesRequest(rule, req)) continue;
    const priority = rule.priority ?? 1;
    const type = rule.action?.type;
    if (type !== 'allow' && type !== 'block') continue;
    const rank = type === 'allow' ? 2 : 1;
    if (!best || priority > best.priority || (priority === best.priority && rank > best.rank)) {
      best = { priority, rank, type, id: rule.id };
    }
  }
  return best ? best.type : 'no_match';
}

describe('scoped image exceptions (build + DNR semantics + budget)', () => {
  it('generates two scoped allow rules at priority 2, passes all positive/negative/subdomain checks, and stays deterministic', async () => {
    const workDir = await mkdtemp(resolve(tmpdir(), 'quietpage-scoped-exc-'));
    try {
      const domainsPath = resolve(workDir, 'domains.txt');
      const easylistPath = resolve(workDir, 'easylist.txt');
      const outA = resolve(workDir, 'dist-a');
      const outB = resolve(workDir, 'dist-b');
      const exceptionsPath = await writeExceptions(workDir);

      await writeFile(
        domainsPath,
        [
          '#TOTAL_LINES=3',
          'aws-v2-cdn.token.im',
          'files.kaiten.ru',
          'tracker.example',
          '',
        ].join('\n'),
      );
      await writeFile(
        easylistPath,
        ['[Adblock Plus 2.0]', '! Fixture EasyList', '||ads.example^$third-party', ''].join('\n'),
      );

      for (const outDir of [outA, outB]) {
        await execFileAsync(
          process.execPath,
          [BUILD_SCRIPT, '--mode', 'prod', '--out', outDir, '--domains', domainsPath, '--domains', easylistPath, '--exceptions', exceptionsPath],
          { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true' }, windowsHide: true },
        );
      }

      const rawA = await readFile(resolve(outA, 'anti_ad.json'), 'utf8');
      const rawB = await readFile(resolve(outB, 'anti_ad.json'), 'utf8');
      assert.equal(rawA, rawB, 'Repeated builds must produce byte-identical anti_ad.json');

      const rules = JSON.parse(rawA);
      const ids = new Set(rules.map((r) => r.id));
      assert.equal(ids.size, rules.length, 'Every rule ID must be unique');

      const blockRules = rules.filter((r) => r.action?.type === 'block');
      const allowRules = rules.filter((r) => r.action?.type === 'allow');
      assert.equal(blockRules.length, 1);
      assert.equal(allowRules.length, 2);

      // Both CDNs remain in block rules (not deleted from raw blocklist)
      assert.ok(blockRules.some((r) => r.condition.requestDomains.includes('aws-v2-cdn.token.im')));
      assert.ok(blockRules.some((r) => r.condition.requestDomains.includes('files.kaiten.ru')));

      // Verify priority 2 (overrides default static block priority 1, below site-pause priority 100)
      for (const rule of allowRules) {
        assert.equal(rule.priority, 2);
        assert.equal(rule.action.type, 'allow');
        assert.equal(rule.condition.domainType, 'thirdParty');
        assert.deepEqual(rule.condition.resourceTypes, ['image']);
      }

      // 1. Positive cases: correct initiator + correct target + thirdParty + image => allow
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'tokenlon.im',
          requestHost: 'aws-v2-cdn.token.im',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'allow',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'faq-ru.kaiten.site',
          requestHost: 'files.kaiten.ru',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'allow',
      );

      // 2. Negative cases: other initiators accessing same target => block
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'other.example',
          requestHost: 'aws-v2-cdn.token.im',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'block',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'other.example',
          requestHost: 'files.kaiten.ru',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'block',
      );

      // 3. Negative cases: same initiator requesting script / xmlhttprequest => block
      for (const resourceType of ['script', 'xmlhttprequest']) {
        assert.equal(
          evaluateStaticDnr(rules, {
            initiator: 'tokenlon.im',
            requestHost: 'aws-v2-cdn.token.im',
            domainType: 'thirdParty',
            resourceType,
          }),
          'block',
        );
        assert.equal(
          evaluateStaticDnr(rules, {
            initiator: 'faq-ru.kaiten.site',
            requestHost: 'files.kaiten.ru',
            domainType: 'thirdParty',
            resourceType,
          }),
          'block',
        );
      }

      // 4. Negative cases: cross-pairing sites and CDNs => block
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'tokenlon.im',
          requestHost: 'files.kaiten.ru',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'block',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'faq-ru.kaiten.site',
          requestHost: 'aws-v2-cdn.token.im',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'block',
      );

      // 5. Subdomain boundary cases (DNR initiatorDomains & requestDomains inherit to subdomains)
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'app.tokenlon.im',
          requestHost: 'aws-v2-cdn.token.im',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'allow',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'tokenlon.im',
          requestHost: 'edge.aws-v2-cdn.token.im',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'allow',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'sub.faq-ru.kaiten.site',
          requestHost: 'files.kaiten.ru',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'allow',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'faq-ru.kaiten.site',
          requestHost: 'cdn.files.kaiten.ru',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'allow',
      );
      // Parent / sibling / lookalike initiators are not covered
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'kaiten.site',
          requestHost: 'files.kaiten.ru',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'block',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'other.kaiten.site',
          requestHost: 'files.kaiten.ru',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'block',
      );
      assert.equal(
        evaluateStaticDnr(rules, {
          initiator: 'not-tokenlon.im',
          requestHost: 'aws-v2-cdn.token.im',
          domainType: 'thirdParty',
          resourceType: 'image',
        }),
        'block',
      );

      // 6. Budget check reports blockRules and allowRules separately without new permissions
      const sites = await loadEnabledSites(RULES_DIR);
      const budget = await checkBudget(outA, { sites });
      assert.equal(budget.ok, true, `Budget check failed: ${budget.errors.join('; ')}`);
      assert.equal(budget.metrics.rules, 3);
      assert.equal(budget.metrics.blockRules, 1);
      assert.equal(budget.metrics.allowRules, 2);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it('omits scoped allow rules when target domains are absent from the blocklist', async () => {
    const workDir = await mkdtemp(resolve(tmpdir(), 'quietpage-scoped-exc-old-'));
    try {
      const domainsPath = resolve(workDir, 'domains.txt');
      const outDir = resolve(workDir, 'dist');
      await writeFile(domainsPath, '#TOTAL_LINES=1\ntracker.example\n');

      await execFileAsync(
        process.execPath,
        [BUILD_SCRIPT, '--mode', 'prod', '--out', outDir, '--domains', domainsPath, '--exceptions', await writeExceptions(workDir)],
        { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true' }, windowsHide: true },
      );

      const rules = JSON.parse(await readFile(resolve(outDir, 'anti_ad.json'), 'utf8'));
      assert.equal(rules.length, 1);
      assert.equal(rules[0].action.type, 'block');
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
