// CSS selector validation for element hiding rules entered by the user.
//
// The build-time compiler (crates/domain-compiler/src/selector.rs) validates list selectors
// with Servo's `selectors` and `cssparser` crates in a narrow configuration. This module
// accepts the same selectors, so a custom rule is valid exactly when the same line in a
// list would be compiled: type, class, id and attribute selectors, combinators, `:not()`,
// `:is()`, `:where()`, `:has()`, the structural pseudo-classes and a fixed set of state
// pseudo-classes. Pseudo-elements, namespace prefixes, nesting (`&`) and other blockers'
// extended syntax are rejected; the extended syntax is reported as `procedural`.
// tests/selector.test.mjs compares both validators on the selectors of the pinned lists and
// on a set of edge cases.

const STATE_PSEUDO_CLASSES = new Set([
  'active', 'any-link', 'checked', 'default', 'defined', 'disabled', 'enabled', 'focus',
  'focus-visible', 'focus-within', 'hover', 'in-range', 'indeterminate', 'invalid', 'link',
  'optional', 'out-of-range', 'placeholder-shown', 'read-only', 'read-write', 'required', 'valid',
]);
const STRUCTURAL_PSEUDO_CLASSES = new Set([
  'first-child', 'last-child', 'only-child', 'root', 'empty', 'scope', 'first-of-type',
  'last-of-type', 'only-of-type',
]);
const CSS2_PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter']);
const PROCEDURAL_PSEUDO_CLASSES = new Set([
  '-abp-contains', '-abp-has', '-abp-properties', 'contains', 'has-text', 'if', 'if-not',
  'matches-attr', 'matches-css', 'matches-css-after', 'matches-css-before', 'matches-media',
  'matches-path', 'matches-prop', 'min-text-length', 'nth-ancestor', 'others', 'remove',
  'remove-attr', 'remove-class', 'shadow', 'style', 'upward', 'watch-attr', 'xpath',
]);

class Invalid extends Error {
  constructor(reason = 'invalidSelector') {
    super(reason);
    this.reason = reason;
  }
}

// ---- Tokenizer (CSS Syntax Level 3, as cssparser implements it) ----

const isDigit = c => c >= '0' && c <= '9';
const isHex = c => isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
const isNewline = c => c === '\n' || c === '\r' || c === '\f';
const isSpace = c => c === ' ' || c === '\t' || isNewline(c);
const isNonPrintable = c => c !== undefined && /[\x01-\x08\x0b\x0e-\x1f\x7f]/.test(c);
const isNameStart = c => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c.charCodeAt(0) >= 0x80 || c === '\0');
const isName = c => isNameStart(c) || isDigit(c) || c === '-';

function tokenize(text) {
  const tokens = [];
  let i = 0;
  const at = k => text[i + k];
  const validEscape = k => at(k) === '\\' && !isNewline(at(k + 1));
  const startsIdent = k =>
    at(k) === '-' ? isNameStart(at(k + 1)) || at(k + 1) === '-' || validEscape(k + 1)
      : isNameStart(at(k)) || validEscape(k);
  const startsNumber = k => {
    const c = at(k);
    if (c === '+' || c === '-') return isDigit(at(k + 1)) || (at(k + 1) === '.' && isDigit(at(k + 2)));
    if (c === '.') return isDigit(at(k + 1));
    return isDigit(c);
  };
  const consumeEscape = () => {
    i++; // backslash
    if (i >= text.length) return '�';
    if (isHex(text[i])) {
      let hex = '';
      while (hex.length < 6 && isHex(text[i] ?? '')) hex += text[i++];
      if (isSpace(text[i] ?? '')) i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
      const code = parseInt(hex, 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '�' : String.fromCodePoint(code);
    }
    return text[i++];
  };
  const consumeName = () => {
    let name = '';
    for (;;) {
      if (isName(text[i])) name += text[i++];
      else if (validEscape(0)) name += consumeEscape();
      else return name;
    }
  };
  const consumeNumber = () => {
    const signed = text[i] === '+' || text[i] === '-';
    let integer = true;
    if (signed) i++;
    while (isDigit(text[i] ?? '')) i++;
    if (text[i] === '.' && isDigit(at(1) ?? '')) {
      integer = false;
      i++;
      while (isDigit(text[i] ?? '')) i++;
    }
    if ((text[i] === 'e' || text[i] === 'E') &&
        (isDigit(at(1) ?? '') || ((at(1) === '+' || at(1) === '-') && isDigit(at(2) ?? '')))) {
      integer = false;
      i += 2;
      while (isDigit(text[i] ?? '')) i++;
    }
    return { signed, integer };
  };

  // An unquoted `url(...)`: one token, or a bad-url token that runs to the next `)`.
  const consumeUrl = () => {
    while (isSpace(text[i])) i++;
    const bad = () => {
      while (i < text.length && text[i] !== ')') {
        if (validEscape(0)) consumeEscape(); else i++;
      }
      i++;
      return { type: 'bad' };
    };
    while (i < text.length) {
      const c = text[i];
      if (c === ')') { i++; return { type: 'url' }; }
      if (isSpace(c)) {
        while (isSpace(text[i])) i++;
        if (i >= text.length || text[i] === ')') { i++; return { type: 'url' }; }
        return bad();
      }
      if (c === '"' || c === "'" || c === '(' || isNonPrintable(c)) return bad();
      if (c === '\\') {
        if (!validEscape(0)) return bad();
        consumeEscape();
      } else {
        i++;
      }
    }
    return { type: 'url' };
  };

  while (i < text.length) {
    const c = text[i];
    if (isSpace(c)) {
      while (i < text.length && isSpace(text[i])) i++;
      tokens.push({ type: 'ws' });
    } else if (c === '"' || c === "'") {
      i++;
      let value = '';
      let bad = false;
      while (i < text.length && text[i] !== c) {
        if (isNewline(text[i])) { bad = true; break; }
        if (text[i] === '\\') {
          if (i + 1 >= text.length) { i++; continue; }
          if (isNewline(text[i + 1])) { i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2; continue; }
          value += consumeEscape();
        } else {
          value += text[i++];
        }
      }
      if (!bad && text[i] === c) i++;
      tokens.push({ type: bad ? 'bad' : 'string', value });
    } else if (c === '#') {
      if (isName(at(1)) || validEscape(1)) {
        i++;
        const id = startsIdent(0);
        tokens.push({ type: 'hash', id, value: consumeName() });
      } else {
        i++;
        tokens.push({ type: 'delim', value: '#' });
      }
    } else if ('()[]{},:;'.includes(c)) {
      i++;
      tokens.push({ type: c });
    } else if (startsNumber(0)) {
      const { signed, integer } = consumeNumber();
      if (startsIdent(0)) tokens.push({ type: 'dimension', signed, integer, unit: consumeName() });
      else if (text[i] === '%') { i++; tokens.push({ type: 'percentage' }); }
      else tokens.push({ type: 'number', signed, integer });
    } else if (c === '-' && at(1) === '-' && at(2) === '>') {
      i += 3;
      tokens.push({ type: 'cdc' });
    } else if (c === '<' && text.startsWith('<!--', i)) {
      i += 4;
      tokens.push({ type: 'cdo' });
    } else if (c === '@' && startsIdent(1)) {
      i++;
      tokens.push({ type: 'at', value: consumeName() });
    } else if (startsIdent(0)) {
      const value = consumeName();
      if (text[i] === '(' && value.toLowerCase() === 'url' && !/^\s*["']/.test(text.slice(i + 1))) {
        i++;
        tokens.push(consumeUrl());
      } else if (text[i] === '(') {
        i++;
        tokens.push({ type: 'function', value });
      } else {
        tokens.push({ type: 'ident', value });
      }
    } else if ('~|^$*'.includes(c) && at(1) === '=') {
      i += 2;
      tokens.push({ type: c + '=' });
    } else {
      i++;
      tokens.push({ type: 'delim', value: c });
    }
  }
  return tokens;
}

/** Groups blocks: function, `(` and `[` tokens get their content; EOF closes open blocks. */
function nest(tokens) {
  const root = [];
  const stack = [{ items: root, close: null }];
  for (const token of tokens) {
    const top = stack[stack.length - 1];
    if (token.type === top.close) {
      stack.pop();
    } else if (token.type === 'function' || token.type === '(' || token.type === '[') {
      const block = { ...token, items: [] };
      top.items.push(block);
      stack.push({ items: block.items, close: token.type === '[' ? ']' : ')' });
    } else {
      top.items.push(token);
    }
  }
  return root;
}

// ---- Parser (the grammar of Servo's selectors crate with the compiler's options) ----

class Stream {
  constructor(items) {
    this.items = items;
    this.pos = 0;
  }
  peekRaw() { return this.items[this.pos]; }
  nextRaw() { return this.items[this.pos++]; }
  skipWs() { while (this.items[this.pos]?.type === 'ws') this.pos++; }
  next() { this.skipWs(); return this.items[this.pos++]; }
  exhausted() { this.skipWs(); return this.pos >= this.items.length; }
}

const isDelim = (token, value) => token?.type === 'delim' && token.value === value;

/** Splits block content at commas, like cssparser's `parse_until_before(Comma)`. */
function splitItems(items) {
  const parts = [[]];
  for (const token of items) {
    if (token.type === ',') parts.push([]);
    else parts[parts.length - 1].push(token);
  }
  return parts;
}

/** True if the tokens contain a bad string or a stray `)` or `]`, at any depth. */
function hasErrorToken(items) {
  return items.some(token => token.type === ')' || token.type === ']' || token.type === 'bad' ||
    (token.items !== undefined && hasErrorToken(token.items)));
}

function parseList(items, context, { forgiving = false, relative = false } = {}) {
  let valid = 0;
  for (const part of splitItems(items)) {
    const stream = new Stream(part);
    try {
      parseComplex(stream, context, relative);
      valid++;
    } catch (error) {
      if (!forgiving || !(error instanceof Invalid)) throw error;
      // A forgiving list drops the selector, but the tokens not yet read must
      // still be free of parse errors (cssparser's expect_no_error_token).
      if (hasErrorToken(part.slice(stream.pos))) throw new Invalid();
    }
  }
  if (!forgiving && valid === 0) throw new Invalid();
}

function parseComplex(stream, context, relative) {
  stream.skipWs();
  if (relative) {
    const token = stream.peekRaw();
    if (isDelim(token, '>') || isDelim(token, '+') || isDelim(token, '~')) {
      stream.nextRaw();
      stream.skipWs();
    }
  }
  for (;;) {
    if (!parseCompound(stream, context)) throw new Invalid();
    let whitespace = false;
    let combinator = false;
    for (;;) {
      const token = stream.peekRaw();
      if (token === undefined) return;
      if (token.type === 'ws') {
        whitespace = true;
        stream.nextRaw();
      } else if (isDelim(token, '>') || isDelim(token, '+') || isDelim(token, '~')) {
        stream.nextRaw();
        combinator = true;
        break;
      } else {
        if (whitespace) { combinator = true; break; }
        throw new Invalid();
      }
    }
    if (!combinator) return;
    stream.skipWs();
  }
}

/** Optional `ns|name`, `*|name`, `|name`, `name` or `*`. Returns true if a type selector was read. */
function parseTypeSelector(stream) {
  const first = stream.peekRaw();
  const second = stream.items[stream.pos + 1];
  const localName = () => {
    const token = stream.nextRaw();
    if (token?.type !== 'ident' && !isDelim(token, '*')) throw new Invalid();
  };
  if (first?.type === 'ident' || isDelim(first, '*')) {
    if (isDelim(second, '|')) {
      if (first.type === 'ident') throw new Invalid(); // namespace prefixes are not declared
      stream.pos += 2;
      localName();
    } else {
      stream.nextRaw();
    }
    return true;
  }
  if (isDelim(first, '|')) {
    stream.nextRaw();
    localName();
    return true;
  }
  return false;
}

function parseCompound(stream, context) {
  let any = parseTypeSelector(stream);
  for (;;) {
    const token = stream.peekRaw();
    if (token?.type === 'hash') {
      if (!token.id) throw new Invalid();
      stream.nextRaw();
    } else if (isDelim(token, '.')) {
      stream.nextRaw();
      if (stream.nextRaw()?.type !== 'ident') throw new Invalid();
    } else if (token?.type === '[') {
      stream.nextRaw();
      parseAttribute(new Stream(token.items));
    } else if (token?.type === ':') {
      stream.nextRaw();
      parsePseudoClass(stream, context);
    } else {
      return any;
    }
    any = true;
  }
}

function parseAttribute(stream) {
  stream.skipWs();
  const first = stream.peekRaw();
  const second = stream.items[stream.pos + 1];
  if (isDelim(first, '*') && isDelim(second, '|')) {
    stream.pos += 2;
    if (stream.nextRaw()?.type !== 'ident') throw new Invalid();
  } else if (isDelim(first, '|')) {
    stream.nextRaw();
    if (stream.nextRaw()?.type !== 'ident') throw new Invalid();
  } else if (first?.type === 'ident') {
    stream.nextRaw();
    if (isDelim(stream.peekRaw(), '|') && stream.items[stream.pos + 1]?.type === 'ident') throw new Invalid();
  } else {
    throw new Invalid();
  }
  if (stream.exhausted()) return;
  const operator = stream.next();
  if (!isDelim(operator, '=') && !['~=', '|=', '^=', '$=', '*='].includes(operator.type)) throw new Invalid();
  const value = stream.next();
  if (value?.type !== 'ident' && value?.type !== 'string') throw new Invalid();
  if (stream.exhausted()) return;
  const flag = stream.next();
  if (flag.type !== 'ident' || !['i', 's'].includes(flag.value.toLowerCase())) throw new Invalid();
  if (!stream.exhausted()) throw new Invalid();
}

function parsePseudoClass(stream, context) {
  const token = stream.nextRaw();
  if (token?.type === 'ident') {
    const name = token.value.toLowerCase();
    if (CSS2_PSEUDO_ELEMENTS.has(name)) throw new Invalid();
    if (STRUCTURAL_PSEUDO_CLASSES.has(name) || STATE_PSEUDO_CLASSES.has(name)) return;
    throw new Invalid();
  }
  if (token?.type === ':') {
    stream.nextRaw(); // `::name` or `::name(...)`: cssparser reads the name before failing
    throw new Invalid();
  }
  if (token?.type !== 'function') throw new Invalid();
  const name = token.value.toLowerCase();
  const inner = new Stream(token.items);
  switch (name) {
    case 'nth-child':
    case 'nth-last-child':
      parseNth(inner);
      if (inner.exhausted()) return;
      if (inner.next()?.type !== 'ident' || inner.items[inner.pos - 1].value.toLowerCase() !== 'of') throw new Invalid();
      parseList(inner.items.slice(inner.pos), context);
      return;
    case 'nth-of-type':
    case 'nth-last-of-type':
      parseNth(inner);
      if (!inner.exhausted()) throw new Invalid();
      return;
    case 'is':
    case 'where':
      parseList(token.items, context, { forgiving: true });
      return;
    case 'not':
      parseList(token.items, context);
      return;
    case 'has':
      if (context.inHas) throw new Invalid();
      parseList(token.items, { ...context, inHas: true }, { relative: true });
      return;
    default:
      throw new Invalid(PROCEDURAL_PSEUDO_CLASSES.has(name) ? 'procedural' : 'invalidSelector');
  }
}

/** `An+B` as cssparser's `parse_nth` reads it. */
function parseNth(stream) {
  const signlessB = () => {
    const token = stream.next();
    if (token?.type !== 'number' || token.signed || !token.integer) throw new Invalid();
  };
  const optionalB = () => {
    const save = stream.pos;
    const token = stream.next();
    if (isDelim(token, '+') || isDelim(token, '-')) return signlessB();
    if (token?.type === 'number' && token.signed && token.integer) return;
    stream.pos = save;
  };
  const nDashDigits = value => {
    if (!(value.length >= 3 && value.slice(0, 2).toLowerCase() === 'n-' && /^[0-9]+$/.test(value.slice(2)))) throw new Invalid();
  };
  const token = stream.next();
  if (token?.type === 'number') {
    if (!token.integer) throw new Invalid();
  } else if (token?.type === 'dimension') {
    if (!token.integer) throw new Invalid();
    const unit = token.unit.toLowerCase();
    if (unit === 'n') optionalB();
    else if (unit === 'n-') signlessB();
    else nDashDigits(token.unit);
  } else if (token?.type === 'ident') {
    const value = token.value.toLowerCase();
    if (value === 'even' || value === 'odd') return;
    if (value === 'n' || value === '-n') optionalB();
    else if (value === 'n-' || value === '-n-') signlessB();
    else nDashDigits(value.startsWith('-') ? token.value.slice(1) : token.value);
  } else if (isDelim(token, '+')) {
    const next = stream.nextRaw();
    if (next?.type !== 'ident') throw new Invalid();
    const value = next.value.toLowerCase();
    if (value === 'n') optionalB();
    else if (value === 'n-') signlessB();
    else nDashDigits(next.value);
  } else {
    throw new Invalid();
  }
}

/**
 * Splits a selector list at its top-level commas (outside strings, brackets and
 * parentheses), as the compiler does, so that each selector is validated on its own.
 */
export function splitSelectorList(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) { escaped = false; continue; }
    if (c === '\\') escaped = true;
    else if ((c === '"' || c === "'") && quote === null) quote = c;
    else if (c === quote) quote = null;
    else if (quote !== null) continue;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Validates one selector: `{ ok: true, css }` with the trimmed selector, or
 * `{ ok: false, reason }` with `procedural` for extended syntax and `invalidSelector`
 * for everything else.
 */
export function validateSelector(text) {
  const css = text.trim();
  if (css === '' || css.includes('{') || css.includes('}') || css.includes('/*')) {
    return { ok: false, reason: 'invalidSelector' };
  }
  try {
    const items = splitItems(nest(tokenize(css)));
    if (items.length !== 1) throw new Invalid();
    parseComplex(new Stream(items[0]), { inHas: false }, false);
    return { ok: true, css };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { ok: false, reason: error.reason };
  }
}

/** Validates every selector of a (possibly comma-separated) rule, one result per selector. */
export function validateSelectors(text) {
  return splitSelectorList(text).map(validateSelector);
}
