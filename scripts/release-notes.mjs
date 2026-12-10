// Checks that a release tag, package.json "version" and CHANGELOG.md agree, and writes the
// release notes for that version (its changelog section plus a short list of assets).
// Used by .github/workflows/release.yml; see docs/releasing.md.
//
// Usage: node scripts/release-notes.mjs --notes-file <path> [--tag vX.Y.Z] [--repo-url <url>]
// When GITHUB_OUTPUT is set, writes `version` and `prerelease` to it.
// Exit codes: 0 consistent, 1 mismatch or bad arguments.
import { appendFile, readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_URL = 'https://github.com/yuxinlumiere83157/quietpage';
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Returns the body of the `## [version] - YYYY-MM-DD` section, without its heading. */
export function changelogSection(changelog, version) {
  const heading = new RegExp(`^## \\[${escape(version)}\\] - \\d{4}-\\d{2}-\\d{2}$`, 'm');
  const match = heading.exec(changelog);
  if (!match) throw new Error(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section`);
  const rest = changelog.slice(match.index + match[0].length);
  const end = rest.search(/^## \[|^\[[^\]]+\]: /m);
  const body = (end === -1 ? rest : rest.slice(0, end)).trim();
  if (!body) throw new Error(`CHANGELOG.md section [${version}] is empty`);
  if (!new RegExp(`^\\[${escape(version)}\\]: \\S+`, 'm').test(changelog)) {
    throw new Error(`CHANGELOG.md has no link reference "[${version}]: ..."`);
  }
  return body;
}

/** Versions below 1.0.0 and versions with a pre-release suffix are published as pre-releases. */
export function isPrerelease(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) throw new Error(`"${version}" is not a semantic version`);
  return match[1] === '0' || match[4] !== undefined;
}

export function releaseInfo({ changelog, version, tag, repoUrl = DEFAULT_REPO_URL }) {
  if (tag !== undefined && tag !== `v${version}`) {
    throw new Error(`tag ${tag} does not match package.json version ${version} (expected v${version})`);
  }
  const prerelease = isPrerelease(version);
  const name = `quietpage-${version}`;
  const notes = [
    changelogSection(changelog, version),
    '',
    '### Assets',
    '',
    `- \`${name}.zip\`: the extension for Chrome; unzip it to a permanent folder and load it unpacked (see [Install](${repoUrl}#install)).`,
    `- \`${name}-firefox.zip\`: the same extension for Firefox. It is not signed by Mozilla, so it installs only in Firefox Developer Edition or Nightly with signature checking turned off (\`xpinstall.signatures.required\` set to \`false\`), or as a temporary add-on in any Firefox (see [Firefox](${repoUrl}#firefox)).`,
    `- \`.sha256\` files: checksums, verify with \`shasum -a 256 -c ${name}.sha256\`.`,
    `- \`.metadata.json\` files: source commit, input list hashes, per-file hashes and tool versions.`,
    '',
    `The packages are reproducible: building this tag with \`node scripts/restore-domains.mjs\` and ` +
      `\`node scripts/package-candidate.mjs --name ${name}\` (and \`--target firefox --name ${name}-firefox\`) gives the same ZIP bytes.`,
    '',
  ].join('\n');
  return { version, prerelease, notes };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [key, value] = [argv[i], argv[i + 1]];
    if (!['--notes-file', '--tag', '--repo-url'].includes(key) || value === undefined) {
      throw new Error(`unknown or incomplete option: ${key}`);
    }
    options[key.slice(2)] = value;
  }
  if (!options['notes-file']) throw new Error('--notes-file is required');
  return options;
}

async function main() {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  try {
    const options = parseArgs(process.argv.slice(2));
    const pkg = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));
    const changelog = await readFile(resolve(repoRoot, 'CHANGELOG.md'), 'utf8');
    const info = releaseInfo({ changelog, version: pkg.version, tag: options.tag, repoUrl: options['repo-url'] });
    await writeFile(options['notes-file'], info.notes);
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, `version=${info.version}\nprerelease=${info.prerelease}\n`);
    }
    console.log(`release-notes: ${info.version}${info.prerelease ? ' (pre-release)' : ''} -> ${options['notes-file']}`);
    return 0;
  } catch (error) {
    console.error(`release-notes: ${error.message}`);
    return 1;
  }
}

async function isEntrypoint(url) {
  if (!process.argv[1]) return false;
  return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(url)));
}

if (await isEntrypoint(import.meta.url)) process.exitCode = await main();
