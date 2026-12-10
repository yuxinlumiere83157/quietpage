import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import { validateSelector } from '../runtime/selector.js';

// runtime/picker.js is a classic script for chrome.scripting.executeScript; load it into a
// context of its own and use the functions it exposes.
const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../runtime/picker.js', import.meta.url), 'utf8'), context);
const { selectorFor, isRandomName, cssEscape } = context.quietpagePicker;

/** Just enough of a DOM for the selector generator: tags, ids, classes, attributes, a tree. */
function dom(build) {
  const all = [];
  const doc = {
    getElementsByClassName: name => all.filter(element => element.classList.includes(name)),
    querySelectorAll(selector) {
      assert.match(selector, /^#/, 'only id lookups');
      const id = selector.slice(1).replace(/\\([0-9a-f]+) |\\(.)/gi, (_, hex, c) => hex ? String.fromCodePoint(parseInt(hex, 16)) : c);
      return all.filter(element => element.id === id);
    },
  };
  const el = (spec, ...children) => {
    const [, tag, id, classes = '', attrs = ''] = /^([a-z0-9-]+)(?:#([^.\[]+))?((?:\.[^.\[]+)*)((?:\[[^\]]+\])*)$/.exec(spec);
    const attributes = Object.fromEntries([...attrs.matchAll(/\[([^=\]]+)=([^\]]*)\]/g)].map(m => [m[1], m[2]]));
    const element = {
      localName: tag,
      id: id ?? '',
      classList: classes.split('.').filter(Boolean),
      ownerDocument: doc,
      parentElement: null,
      children,
      getAttribute: name => attributes[name] ?? null,
    };
    for (const child of children) child.parentElement = element;
    all.push(element);
    return element;
  };
  const root = build(el);
  return { root, find: test => all.find(test) };
}

describe('selector generation', () => {
  it('recognises generated names', () => {
    for (const name of ['css-1x2y3z', 'sc-bdVaJa', 'jsx-123456', 'Title_main__3xT9k', 'a8f3k2', 'ad-1693827364',
      'div-gpt-ad-1234567890-0', 'e1f2a3b4c5', 'svelte-x7k2p9', 'x9Rt2pQ']) {
      assert.equal(isRandomName(name), true, name);
    }
    for (const name of ['ad-banner', 'sidebar', 'col-12', 'h1', 'adContainer', 'top-ad-slot', 'promo_box', 'mt-4',
      'sponsoredPostWrapper', 'grid-cols-3', 'v2', 'header__nav--open', 'card']) {
      assert.equal(isRandomName(name), false, name);
    }
  });

  it('escapes like CSS.escape', () => {
    assert.equal(cssEscape('1a'), '\\31 a');
    assert.equal(cssEscape('-1a'), '-\\31 a');
    assert.equal(cssEscape('-'), '\\-');
    assert.equal(cssEscape('a:b.c'), 'a\\:b\\.c');
    assert.equal(cssEscape('é_x-y'), 'é_x-y');
  });

  it('prefers a stable id, then stable classes, then a stable attribute', () => {
    const { find } = dom(el => el('body',
      el('div#top-ad.banner'),
      el('div#ad-1693827364.promo-box.css-1x2y3z.is-active'),
      el('div.css-9z8y7x[data-testid=sponsored-card]'),
      el('div.sidebar-ad.ad'),
      el('div.ad')));
    assert.equal(selectorFor(find(e => e.id === 'top-ad')), '#top-ad');
    assert.equal(selectorFor(find(e => e.id === 'ad-1693827364')), 'div.promo-box', 'random id, random and state classes skipped');
    assert.equal(selectorFor(find(e => e.classList.includes('css-9z8y7x'))), 'div[data-testid="sponsored-card"]');
    assert.equal(selectorFor(find(e => e.classList.includes('sidebar-ad'))), 'div.sidebar-ad.ad', 'rarest class first');
  });

  it('builds a child path from the nearest anchored ancestor, with positions where needed', () => {
    const { find } = dom(el => el('body',
      el('section#feed',
        el('div', el('span'), el('a')),
        el('div', el('span'), el('span'))),
      el('div.css-1a2b3c', el('img'))));
    const second = find(e => e.localName === 'div' && e.parentElement?.id === 'feed' && e.children[1].localName === 'span');
    assert.equal(selectorFor(second.children[1]), '#feed > div:nth-of-type(2) > span:nth-of-type(2)');
    assert.equal(selectorFor(find(e => e.localName === 'a')), '#feed > div:nth-of-type(1) > a');
    assert.equal(selectorFor(find(e => e.localName === 'img')), 'body > div > img', 'stops at body');
  });

  it('only produces selectors the rule validation accepts', () => {
    const { find } = dom(el => el('body',
      el('div#1st.\\:odd'),
      el('div.2col.-x'),
      el('p[name=a"b]')));
    for (const element of [find(e => e.id === '1st'), find(e => e.classList.includes('2col')), find(e => e.localName === 'p')]) {
      const css = selectorFor(element);
      assert.equal(validateSelector(css).ok, true, css);
    }
  });
});
