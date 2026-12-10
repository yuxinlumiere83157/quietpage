// Element picker and temporary removal, injected into the top frame from the popup.
//
// `quietpagePicker.start('remove')`: every click hides the clicked element until the page is
// reloaded. `quietpagePicker.start('pick')`: the clicked element is selected and a selector
// for it is proposed; the user can widen it to a parent, narrow it back, edit it, see how many
// elements it matches, preview the result, and save it as a site rule (`host##selector`)
// through the background worker. Esc leaves either mode.
//
// The highlight and the panel live in a closed shadow root on a fixed, full-viewport host
// element that ignores the pointer, so the page's styles do not reach them and the page
// below stays hit-testable. Page events are stopped in the capture phase while a mode is on.
(() => {
  if (globalThis.quietpagePicker) return;

  const SAVE_MESSAGE = 'picker-save';
  const STATE_CLASSES = new Set([
    'active', 'current', 'selected', 'hover', 'hovered', 'focus', 'focused', 'open', 'opened', 'closed',
    'show', 'shown', 'hide', 'hidden', 'visible', 'invisible', 'expanded', 'collapsed', 'checked',
    'disabled', 'enabled', 'loading', 'loaded', 'in', 'out', 'fade', 'animated', 'sticky', 'fixed',
  ]);
  const STABLE_ATTRIBUTES = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-component', 'data-ad', 'name', 'role'];
  const MAX_CLASSES = 3;
  const MAX_DEPTH = 5;
  const MAX_OUTLINES = 50;

  /** CSS.escape (CSSOM), also usable where CSS is not defined. */
  function cssEscape(value) {
    let result = '';
    for (let i = 0; i < value.length; i++) {
      const c = value[i];
      const code = value.charCodeAt(i);
      if (code === 0) result += '\uFFFD';
      else if ((code >= 1 && code <= 0x1f) || code === 0x7f ||
          (i === 0 && code >= 0x30 && code <= 0x39) ||
          (i === 1 && code >= 0x30 && code <= 0x39 && value[0] === '-')) result += '\\' + code.toString(16) + ' ';
      else if (i === 0 && c === '-' && value.length === 1) result += '\\-';
      else if (code >= 0x80 || c === '-' || c === '_' || /[0-9A-Za-z]/.test(c)) result += c;
      else result += '\\' + c;
    }
    return result;
  }

  /**
   * True for names that look generated per build or per page view: CSS-in-JS and CSS module
   * hashes (`css-1x2y3z`, `sc-bdVaJa`, `Title_main__3xT9k`), long digit runs (`ad-1693827364`)
   * and letter–digit jumbles (`a8f3k2`).
   */
  function isRandomName(name) {
    if (/\d{4,}/.test(name)) return true;
    if (/^(css|sc|jsx|emotion|svelte|styled|tw)-/i.test(name) && /\d|[a-z][A-Z]/.test(name.slice(name.indexOf('-') + 1))) return true;
    for (const token of name.split(/[-_]+/)) {
      if (token.length < 5) continue;
      const digits = (token.match(/\d/g) ?? []).length;
      const switches = (token.match(/\d(?=\D)|\D(?=\d)/g) ?? []).length;
      if (digits >= 2 && switches >= 2) return true;
      const humps = token.match(/[a-z](?=[A-Z])/g)?.length ?? 0;
      if (humps >= 2 && token.length / (humps + 1) < 3) return true;
      if (digits >= 1 && switches >= 1 && /^[0-9a-f]{6,}$/i.test(token)) return true;
    }
    return false;
  }

  const isStateClass = name => STATE_CLASSES.has(name.toLowerCase()) || /^(is|has)-/i.test(name);

  /** Classes worth keeping in a selector, most distinctive first (fewest elements in the document). */
  function stableClasses(element) {
    const doc = element.ownerDocument;
    return [...new Set(element.classList)]
      .filter(name => !isRandomName(name) && !isStateClass(name))
      .map(name => ({ name, count: doc.getElementsByClassName(name).length }))
      .sort((a, b) => a.count - b.count || a.name.localeCompare(b.name))
      .slice(0, MAX_CLASSES)
      .map(({ name }) => name);
  }

  const stableId = element => element.id && !isRandomName(element.id) ? element.id : '';

  /** The element's own part of a selector: `#id`, `tag.class`, `tag[attr="v"]` or `tag`. */
  function compound(element) {
    const id = stableId(element);
    if (id && element.ownerDocument.querySelectorAll('#' + cssEscape(id)).length === 1) {
      return { css: '#' + cssEscape(id), anchored: true };
    }
    const tag = element.localName;
    const classes = stableClasses(element);
    if (classes.length) return { css: tag + classes.map(name => '.' + cssEscape(name)).join(''), anchored: true };
    for (const name of STABLE_ATTRIBUTES) {
      const value = element.getAttribute(name);
      if (value && value.length <= 80 && !/[\x00-\x1f\x7f]/.test(value) && !isRandomName(value)) {
        return { css: `${tag}[${name}="${value.replace(/["\\]/g, '\\$&')}"]`, anchored: true };
      }
    }
    return { css: tag, anchored: false };
  }

  /** `tag:nth-of-type(n)` when siblings share the tag. */
  function positioned(element, css) {
    const parent = element.parentElement;
    if (!parent) return css;
    const same = [...parent.children].filter(child => child.localName === element.localName);
    return same.length > 1 ? `${css}:nth-of-type(${same.indexOf(element) + 1})` : css;
  }

  /**
   * A selector for `element`: its own id, classes or a stable attribute when it has any;
   * otherwise a child path from the nearest ancestor that has them (at most MAX_DEPTH
   * steps), with positions only where an element has nothing better.
   */
  function selectorFor(element) {
    const own = compound(element);
    if (own.anchored) return own.css;
    const parts = [positioned(element, own.css)];
    let current = element.parentElement;
    for (let depth = 1; current && depth < MAX_DEPTH; depth++, current = current.parentElement) {
      if (current.localName === 'body' || current.localName === 'html') {
        parts.unshift(current.localName);
        break;
      }
      const part = compound(current);
      parts.unshift(part.anchored ? part.css : positioned(current, part.css));
      if (part.anchored) break;
    }
    return parts.join(' > ');
  }

  // ---- UI ----

  const STYLE = `
:host { all: initial }
.box { position: fixed; pointer-events: none; box-sizing: border-box; border: 2px solid #d93025;
  background: rgba(217, 48, 37, .15); border-radius: 2px; display: none }
.box.match { border-color: #1a73e8; background: rgba(26, 115, 232, .12) }
.panel { position: fixed; right: 16px; bottom: 16px; width: 360px; max-width: calc(100vw - 32px);
  box-sizing: border-box; padding: 12px; pointer-events: auto; color: #202124; background: #fff;
  border: 1px solid #bbb; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.25);
  font: 13px/1.45 system-ui, sans-serif; text-align: left; direction: ltr }
.panel.top { bottom: auto; top: 16px }
p { margin: 0 0 8px }
input { box-sizing: border-box; width: 100%; margin: 0 0 6px; padding: 4px 6px; font: 12px/1.4 ui-monospace, monospace;
  color: inherit; background: #fff; border: 1px solid #999; border-radius: 4px }
.count { min-height: 1.4em; color: #555 }
.count[data-state=error] { color: #c5221f }
.buttons { display: flex; flex-wrap: wrap; gap: 6px }
button { font: inherit; padding: 4px 10px; color: inherit; background: #f1f3f4; border: 1px solid #aaa;
  border-radius: 4px; cursor: pointer }
button:disabled { opacity: .5; cursor: default }
button[aria-pressed=true] { background: #d2e3fc }
button.primary { color: #fff; background: #1a73e8; border-color: #1a73e8 }
[hidden] { display: none !important }`;

  let session = null;

  function message(key, ...substitutions) {
    return chrome.i18n.getMessage(key, substitutions.map(String)) || key;
  }

  function el(tag, attributes = {}, text = '') {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (text) node.textContent = text;
    return node;
  }

  function hideInline(element, saved) {
    if (saved && !saved.has(element)) {
      saved.set(element, [element.style.getPropertyValue('display'), element.style.getPropertyPriority('display')]);
    }
    element.style.setProperty('display', 'none', 'important');
  }

  function restoreInline(saved) {
    for (const [element, [value, priority]] of saved) {
      if (value) element.style.setProperty('display', value, priority);
      else element.style.removeProperty('display');
    }
    saved.clear();
  }

  function start(mode) {
    session?.stop();
    const host = document.createElement('quietpage-picker');
    for (const [name, value] of [['all', 'initial'], ['position', 'fixed'], ['inset', '0'], ['z-index', '2147483647'],
      ['pointer-events', 'none'], ['display', 'block']]) host.style.setProperty(name, value, 'important');
    const root = host.attachShadow({ mode: 'closed' });
    root.append(el('style', {}, STYLE));
    const hover = el('div', { class: 'box' });
    const outlines = el('div');
    const panel = el('div', { class: 'panel', role: 'dialog', 'aria-label': message('pickerTitle') });
    root.append(outlines, hover, panel);

    const state = {
      mode,
      selected: null,
      path: [],
      preview: false,
      previewed: new Map(),
      matches: [],
      removed: 0,
    };

    // Panel content.
    const intro = el('p');
    const input = el('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', 'aria-label': message('pickerSelector') });
    const count = el('p', { class: 'count', role: 'status' });
    const buttons = el('div', { class: 'buttons' });
    const button = (action, key, extra = {}) => {
      const node = el('button', { type: 'button', 'data-action': action, ...extra }, message(key));
      buttons.append(node);
      return node;
    };
    const wider = button('wider', 'pickerWider');
    const narrower = button('narrower', 'pickerNarrower');
    const preview = button('preview', 'pickerPreview', { 'aria-pressed': 'false' });
    const save = button('save', 'pickerSave', { class: 'primary' });
    const again = button('again', 'pickerAgain');
    const close = button('close', mode === 'remove' ? 'pickerDone' : 'pickerCancel');
    // The panel stays where it is, so that its buttons can be reached; this moves it to the
    // other corner when it covers what is to be picked.
    const move = button('move', 'pickerMove');
    panel.append(intro, input, count, buttons);

    function contains(node) {
      return node === host;
    }

    function place(box, element) {
      const rect = element.getBoundingClientRect();
      Object.assign(box.style, {
        display: rect.width || rect.height ? 'block' : 'none',
        left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px',
      });
    }

    function pickable(target) {
      return target instanceof Element && !contains(target) && target !== document.documentElement && target !== document.body;
    }

    function currentMatches() {
      try {
        return [...document.querySelectorAll(input.value)].filter(node => !contains(node));
      } catch {
        return null;
      }
    }

    function drawOutlines() {
      const boxes = state.matches.slice(0, MAX_OUTLINES).map(element => {
        const box = el('div', { class: 'box match' });
        place(box, element);
        return box;
      });
      outlines.replaceChildren(...boxes);
    }

    function refresh() {
      restoreInline(state.previewed);
      const matches = state.selected ? currentMatches() : [];
      state.matches = matches ?? [];
      if (state.selected) {
        count.dataset.state = matches === null ? 'error' : 'ok';
        count.textContent = matches === null ? message('pickerInvalid') : message('pickerMatches', state.matches.length);
      }
      if (state.preview) for (const element of state.matches) hideInline(element, state.previewed);
      hover.style.display = 'none';
      if (state.preview) outlines.replaceChildren();
      else drawOutlines();
      save.disabled = !state.matches.length;
      preview.disabled = !state.matches.length;
      preview.setAttribute('aria-pressed', String(state.preview));
    }

    function render() {
      const picking = mode === 'pick';
      const chosen = picking && state.selected;
      intro.textContent = mode === 'remove'
        ? message('pickerRemoveIntro') + (state.removed ? ' ' + message('pickerRemoved', state.removed) : '')
        : chosen ? message('pickerChosenIntro') : message('pickerPickIntro');
      for (const node of [input, count, wider, narrower, preview, save, again]) node.hidden = !chosen;
      if (chosen) {
        const parent = state.selected.parentElement;
        wider.disabled = !parent || !pickable(parent);
        narrower.disabled = state.path.length === 0;
      } else {
        outlines.replaceChildren();
        count.textContent = '';
      }
    }

    function select(element) {
      state.selected = element;
      input.value = selectorFor(element);
      render();
      refresh();
      input.focus();
    }

    // Page events: stopped while the picker is on, except those for the panel.
    const swallow = event => {
      if (event.composedPath().includes(host)) return true;
      event.preventDefault();
      event.stopImmediatePropagation();
      return false;
    };
    const handlers = {
      mousemove(event) {
        if (swallow(event) || state.selected) return;
        const target = document.elementFromPoint(event.clientX, event.clientY);
        if (pickable(target)) place(hover, target);
        else hover.style.display = 'none';
      },
      click(event) {
        if (swallow(event)) return;
        const target = document.elementFromPoint(event.clientX, event.clientY);
        if (!pickable(target)) return;
        if (mode === 'remove') {
          hideInline(target);
          state.removed++;
          hover.style.display = 'none';
          render();
        } else if (!state.selected) {
          state.path = [];
          select(target);
        }
      },
      keydown(event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          stop();
        } else if (!event.composedPath().includes(host)) {
          // Keys meant for the page would act on what the user is picking from.
          event.stopImmediatePropagation();
        }
      },
      scroll() {
        hover.style.display = 'none';
        if (state.selected && !state.preview) drawOutlines();
      },
    };
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'dblclick', 'contextmenu']) {
      handlers[type] = swallow;
    }
    handlers.resize = handlers.scroll;
    for (const [type, handler] of Object.entries(handlers)) window.addEventListener(type, handler, true);

    // Events in the panel stay in the panel: the page would see them on the host element.
    for (const type of ['click', 'dblclick', 'auxclick', 'contextmenu', 'mousedown', 'mouseup', 'pointerdown', 'pointerup',
      'keydown', 'keyup', 'keypress', 'input', 'change', 'focusin', 'focusout', 'wheel']) {
      panel.addEventListener(type, event => event.stopPropagation());
    }

    // Panel actions.
    let inputTimer = 0;
    input.addEventListener('input', () => {
      clearTimeout(inputTimer);
      inputTimer = setTimeout(refresh, 150);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !save.disabled) save.click();
    });
    move.addEventListener('click', () => panel.classList.toggle('top'));
    wider.addEventListener('click', () => {
      state.path.push(state.selected);
      select(state.selected.parentElement);
    });
    narrower.addEventListener('click', () => select(state.path.pop()));
    preview.addEventListener('click', () => {
      state.preview = !state.preview;
      refresh();
    });
    again.addEventListener('click', () => {
      state.preview = false;
      restoreInline(state.previewed);
      state.selected = null;
      state.path = [];
      render();
    });
    close.addEventListener('click', () => stop());
    save.addEventListener('click', async () => {
      clearTimeout(inputTimer);
      refresh();
      if (save.disabled) return;
      for (const node of buttons.children) node.disabled = true;
      input.disabled = true;
      let reply;
      try {
        reply = await chrome.runtime.sendMessage({ type: SAVE_MESSAGE, selector: input.value });
      } catch (error) {
        reply = { ok: false, error: error.message };
      }
      input.disabled = false;
      if (reply?.ok) {
        count.dataset.state = 'saved';
        count.textContent = message('pickerSaved', reply.rule);
        for (const node of buttons.children) node.hidden = node !== close;
        close.disabled = false;
        close.textContent = message('pickerDone');
        state.preview = false;
        restoreInline(state.previewed);
        outlines.replaceChildren();
        setTimeout(() => { if (session === current) stop(); }, 2500);
      } else {
        count.dataset.state = 'error';
        count.textContent = message('pickerSaveFailed', reply?.error ?? '');
        render();
        refresh();
      }
    });

    function stop() {
      clearTimeout(inputTimer);
      for (const [type, handler] of Object.entries(handlers)) window.removeEventListener(type, handler, true);
      restoreInline(state.previewed);
      host.remove();
      if (session === current) session = null;
    }


    const current = { stop, mode };
    session = current;
    render();
    document.documentElement.append(host);
    return current;
  }

  globalThis.quietpagePicker = { start, stop: () => session?.stop(), selectorFor, compound, isRandomName, cssEscape };
})();
