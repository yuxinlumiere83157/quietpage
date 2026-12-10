// Converts user-entered Adblock Plus rules: network rules into dynamic DNR rules, element
// hiding rules into data for runtime/cosmetic.js.
//
// Block rules accept the same subset as the build-time compiler
// (crates/domain-compiler) and produce the same conditions:
// - `||host^` (optionally `$third-party`, `$3p` or `$all`): third-party requests of the
//   six default types (image, script, xmlhttprequest, ping, media, sub_frame);
// - `||host^$type[,type…][,third-party]`: only those resource types;
// - `||host/path[$type…][,third-party]`: one `urlFilter`, case-insensitive.
// `@@` in front of any of these makes an allow rule with the same condition, except that
// `@@||host^` without types allows every request to the host. Allow rules take
// precedence over all list rules and custom blocks; pausing a site takes precedence
// over everything.
//
// Element hiding rules use the same syntax and validation as the build-time compiler:
// `##selector` hides on every site, `sites##selector` on the listed sites, where `sites` is a
// comma-separated list of hosts (subdomains included), `name.*` wildcard sites and `~host`
// exclusions. Selectors are checked by runtime/selector.js. Exceptions (`#@#`), extended
// selectors, scriptlets, HTML filters and style injection are not supported.
//
// Lines that are not supported are reported with a line number and an error code.
import { splitSelectorList, validateSelector } from './selector.js';

export const DEFAULT_BLOCK_TYPES = ['image', 'script', 'xmlhttprequest', 'ping', 'media', 'sub_frame'];
export const CUSTOM_BLOCK_PRIORITY = 1;
export const CUSTOM_ALLOW_PRIORITY = 3;
export const MAX_CUSTOM_RULES = 5000;
export const MAX_CUSTOM_HIDING_RULES = 5000;

const TYPE_OPTIONS = {
  font: 'font',
  image: 'image',
  media: 'media',
  object: 'object',
  other: 'other',
  ping: 'ping',
  script: 'script',
  stylesheet: 'stylesheet',
  subdocument: 'sub_frame',
  websocket: 'websocket',
  xmlhttprequest: 'xmlhttprequest',
};
const NON_TYPE_OPTIONS = new Set([
  '~third-party', '~3p', 'first-party', '1p', '~first-party', '~1p', 'strict1p', 'strict3p',
  'document', 'doc', '~document', '~doc', 'popup', 'popunder', 'important', 'match-case',
  '~match-case', 'badfilter', 'elemhide', 'ehide', 'generichide', 'ghide', 'specifichide',
  'shide', 'genericblock', 'collapse', '~collapse', 'inline-script', 'inline-font', 'empty',
  'mp4', 'cname',
]);
/** Markers that start the element hiding part of a line, longest first (as in the compiler). */
const COSMETIC_MARKERS = [
  ['#@?#', 'procedural'], ['#@$#', 'scriptlet'], ['#@%#', 'scriptlet'], ['#@#', 'unhide'],
  ['#?#', 'procedural'], ['#$#', 'scriptlet'], ['#%#', 'scriptlet'], ['##', null],
];

/** Same rules as the compiler's `Domain`: two or more labels of a-z, 0-9 and inner `-`. */
export function isValidHost(host) {
  if (!host.includes('.') || host.length > 253) return false;
  return host.split('.').every(label =>
    label.length > 0 && label.length <= 63 && /^[a-z0-9-]+$/i.test(label) &&
    !label.startsWith('-') && !label.endsWith('-'));
}

class RuleError extends Error {
  constructor(code, detail = '') {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** Parses an option list; mirrors the compiler, including which problem is reported first. */
function parseOptions(opts) {
  if (opts === '') throw new RuleError('malformed');
  const types = new Set();
  let thirdParty = false;
  let all = false;
  let domainScoped = '';
  let unsupported = '';
  let negated = '';
  let unknown = '';
  let empty = false;
  for (const opt of opts.split(',')) {
    if (opt === 'third-party' || opt === '3p') thirdParty = true;
    else if (opt === 'all') all = true;
    else if (opt === '') empty = true;
    else if (opt.startsWith('domain=')) domainScoped ||= opt;
    else if (opt in TYPE_OPTIONS) types.add(TYPE_OPTIONS[opt]);
    else if (opt.startsWith('~') && opt.slice(1) in TYPE_OPTIONS) negated ||= opt;
    else if (opt.includes('=') || NON_TYPE_OPTIONS.has(opt)) unsupported ||= opt;
    else unknown ||= opt;
  }
  if (domainScoped) throw new RuleError('domainScoped', domainScoped);
  if (unsupported) throw new RuleError('unsupportedOption', unsupported);
  if (all && types.size > 0) throw new RuleError('unsupportedOption', 'all');
  if (negated) throw new RuleError('negatedType', negated);
  if (unknown) throw new RuleError('unknownType', unknown);
  if (empty) throw new RuleError('malformed');
  return { types: [...types].sort(), thirdParty, all };
}

function hostOf(raw) {
  const host = raw.toLowerCase();
  if (!isValidHost(host)) throw new RuleError('invalidHost', raw);
  return host;
}

/** Converts one trimmed rule (without `@@`) into a DNR condition. */
function parseCondition(rule) {
  if (!rule.startsWith('||')) {
    const regex = rule.length > 1 && rule.startsWith('/') && (rule.endsWith('/') || rule.includes('/$'));
    throw new RuleError(regex ? 'regex' : 'notAnchored');
  }
  const rest = rule.slice(2);
  const hostEnd = rest.search(/[/^$*|]/);
  const end = hostEnd === -1 ? rest.length : hostEnd;

  if (end > 0 && rest[end] === '/') {
    const tail = rest.slice(end);
    const dollar = tail.indexOf('$');
    if (dollar !== -1 && tail.indexOf('$', dollar + 1) !== -1) throw new RuleError('malformed');
    const path = dollar === -1 ? tail : tail.slice(0, dollar);
    const options = dollar === -1 ? { types: [], thirdParty: false, all: false } : parseOptions(tail.slice(dollar + 1));
    if (options.all) throw new RuleError('unsupportedOption', 'all');
    const host = hostOf(rest.slice(0, end));
    if (!/^[\x00-\x7f]*$/.test(path)) throw new RuleError('nonAscii');
    if (!/^\/[\x21-\x7e]*$/.test(path)) throw new RuleError('malformed');
    if (path.slice(0, -1).includes('|')) throw new RuleError('pathPipe');
    return {
      ...(options.thirdParty ? { domainType: 'thirdParty' } : {}),
      isUrlFilterCaseSensitive: false,
      ...(options.types.length ? { resourceTypes: options.types } : {}),
      urlFilter: `||${host}${path}`,
    };
  }

  const caret = rest.indexOf('^');
  if (caret === -1) throw new RuleError('notAnchored');
  const rawHost = rest.slice(0, caret);
  const tail = rest.slice(caret + 1);
  if (rawHost.includes('/')) throw new RuleError('pathPipe');
  if (rawHost.includes('*')) throw new RuleError('notAnchored');
  if (/\s/.test(tail)) throw new RuleError('malformed');
  if (tail !== '' && !tail.startsWith('$')) throw new RuleError(tail.includes('/') ? 'pathPipe' : 'notAnchored');
  const options = tail === '' ? { types: [], thirdParty: false, all: false } : parseOptions(tail.slice(1));
  const host = hostOf(rawHost);
  if (options.types.length === 0) {
    return { kind: 'host', domainType: 'thirdParty', requestDomains: [host], resourceTypes: [...DEFAULT_BLOCK_TYPES] };
  }
  return {
    ...(options.thirdParty ? { domainType: 'thirdParty' } : {}),
    requestDomains: [host],
    resourceTypes: options.types,
  };
}

/** The first element hiding marker in a line: `{domains, error, body}`, or null. */
function splitCosmetic(line) {
  for (let at = line.indexOf('#'); at !== -1; at = line.indexOf('#', at + 1)) {
    const found = COSMETIC_MARKERS.find(([marker]) => line.startsWith(marker, at));
    if (found) return { domains: line.slice(0, at), error: found[1], body: line.slice(at + found[0].length).trim() };
  }
  return null;
}

/** `a.test,name.*,~b.a.test` → `{include, exclude}`; throws on anything the compiler would drop. */
function parseSites(text) {
  const include = new Set();
  const exclude = new Set();
  for (const entry of text.split(',').map(part => part.trim()).filter(Boolean)) {
    const excluded = entry.startsWith('~');
    const name = (excluded ? entry.slice(1) : entry).toLowerCase();
    const wildcard = name.endsWith('.*');
    if (wildcard ? excluded || !isValidHost(name.slice(0, -2) + '.test') : !isValidHost(name)) {
      throw new RuleError('invalidDomain', entry);
    }
    (excluded ? exclude : include).add(name);
  }
  return { include: [...include].sort(), exclude: [...exclude].sort() };
}

/** Converts one element hiding line (see the top of this file). */
function parseHiding({ domains, error, body }) {
  if (error) throw new RuleError(error);
  if (body.startsWith('+js(')) throw new RuleError('scriptlet');
  if (body.endsWith('}') && body.includes('{')) throw new RuleError('styleRule');
  if (body.startsWith('^')) throw new RuleError('htmlFilter');
  if (body === '') throw new RuleError('malformed');
  const sites = parseSites(domains);
  const selectors = [];
  for (const part of splitSelectorList(body)) {
    const result = validateSelector(part);
    if (!result.ok) throw new RuleError(result.reason, part.trim());
    selectors.push(result.css);
  }
  return { ...sites, selectors };
}

/**
 * Converts the text of the custom rules box.
 * Returns `{rules, sources, hiding, errors}`: `rules` are DNR rules without ids, in line
 * order; `sources[i]` is the line that produced `rules[i]`; `hiding` are the element hiding
 * rules `{text, include, exclude, selectors}`; `errors` are `{line, text, code, detail}`
 * with 1-based line numbers.
 */
export function compileCustomRules(text) {
  const rules = [];
  const sources = [];
  const hiding = [];
  const errors = [];
  const seen = new Set();
  const seenHiding = new Set();
  String(text ?? '').split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('!') || line.startsWith('[')) return;
    try {
      const cosmetic = splitCosmetic(line);
      if (cosmetic) {
        const rule = parseHiding(cosmetic);
        if (seenHiding.has(line)) return;
        if (hiding.length >= MAX_CUSTOM_HIDING_RULES) throw new RuleError('tooMany', String(MAX_CUSTOM_HIDING_RULES));
        seenHiding.add(line);
        hiding.push({ text: line, ...rule });
        return;
      }
      const allow = line.startsWith('@@');
      const { kind, ...condition } = parseCondition(allow ? line.slice(2) : line);
      if (allow && kind === 'host') {
        delete condition.domainType;
        delete condition.resourceTypes;
      }
      const rule = {
        action: { type: allow ? 'allow' : 'block' },
        condition,
        priority: allow ? CUSTOM_ALLOW_PRIORITY : CUSTOM_BLOCK_PRIORITY,
      };
      const key = JSON.stringify(rule);
      if (seen.has(key)) return;
      if (rules.length >= MAX_CUSTOM_RULES) throw new RuleError('tooMany', String(MAX_CUSTOM_RULES));
      seen.add(key);
      rules.push(rule);
      sources.push(line);
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      errors.push({ line: index + 1, text: line, code: error.code, detail: error.detail });
    }
  });
  return { rules, sources, hiding, errors };
}
