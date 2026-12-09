export function installShadowCardFilters(rules) {
  if (!Array.isArray(rules) || !rules.length) return;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const st = {
    observerCount: 0,
    callbackCount: 0,
    mutationsProcessed: 0,
    nodesProcessed: 0,
    cardsEvaluated: 0,
    cardsHidden: 0,
    cardsRestored: 0,
    attachShadowHits: 0,
    observedScopes: [],
  };
  try {
    Object.defineProperty(window, Symbol.for('quietpage.shadowFilterStats'), {
      value: st,
      configurable: true,
    });
  } catch {}

  const savedDisplay = new WeakMap();
  const hiddenCards = new Set();
  const topRoots = new Set();
  const topRootSet = new WeakSet();
  const observed = new WeakSet();
  const cardRules = new WeakMap();
  const pending = new Set();
  let flushScheduled = false;

  const watchedTags = new Map();
  for (const rule of rules) {
    const chain = [...rule.containerPath, rule.cardSelector];
    for (let depth = 0; depth < chain.length; depth++) {
      const tag = chain[depth].toLowerCase();
      const list = watchedTags.get(tag) || [];
      list.push({ rule, depth, isCard: depth === chain.length - 1 });
      watchedTags.set(tag, list);
    }
  }

  function extractAttrs(selector) {
    const out = [];
    for (const m of selector.matchAll(/\[\s*([a-zA-Z_][\w-]*)/g)) {
      if (!out.includes(m[1])) out.push(m[1]);
    }
    return out;
  }

  function inContainerChain(host, rule, depth) {
    if (!host || host.nodeType !== 1 || !host.isConnected) return false;
    let cur = host;
    for (let i = depth; i >= 0; i--) {
      if (!cur || cur.nodeType !== 1 || !cur.matches(rule.containerPath[i])) return false;
      const root = cur.getRootNode?.();
      if (i === 0) return root === document;
      if (!root?.host) return false;
      cur = root.host;
    }
    return false;
  }

  function inVerifiedCardChain(card, rule) {
    if (!card || card.nodeType !== 1 || !card.isConnected) return false;
    if (!card.matches(rule.cardSelector)) return false;
    const root = card.getRootNode?.();
    return Boolean(root?.host && inContainerChain(root.host, rule, rule.containerPath.length - 1));
  }

  function evaluateCard(card, rule) {
    st.cardsEvaluated++;
    const hide =
      inVerifiedCardChain(card, rule) &&
      card.matches(rule.hostMatchSelector) &&
      Boolean(card.shadowRoot?.querySelector(rule.shadowMatchSelector));

    if (hide) {
      if (!savedDisplay.has(card)) {
        const ref = new WeakRef(card);
        savedDisplay.set(card, {
          v: card.style.getPropertyValue('display'),
          p: card.style.getPropertyPriority('display'),
          ref,
        });
        card.style.setProperty('display', 'none', 'important');
        hiddenCards.add(ref);
        st.cardsHidden++;
      } else if (card.style.getPropertyValue('display') !== 'none') {
        card.style.setProperty('display', 'none', 'important');
      }
    } else if (savedDisplay.has(card)) {
      const prev = savedDisplay.get(card);
      savedDisplay.delete(card);
      hiddenCards.delete(prev.ref);
      if (prev.v) card.style.setProperty('display', prev.v, prev.p);
      else card.style.removeProperty('display');
      st.cardsRestored++;
    }
  }

  function scheduleCard(card, rule) {
    cardRules.set(card, rule);
    pending.add(card);
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(() => {
        flushScheduled = false;
        const batch = [...pending];
        pending.clear();
        for (const el of batch) {
          const r = cardRules.get(el);
          if (r && (el.isConnected || savedDisplay.has(el))) evaluateCard(el, r);
        }
      });
    }
  }

  function scheduleDetachedHiddenCards() {
    for (const ref of hiddenCards) {
      const card = ref.deref();
      if (!card) {
        hiddenCards.delete(ref);
        continue;
      }
      const r = cardRules.get(card);
      if (r && !inVerifiedCardChain(card, r)) scheduleCard(card, r);
    }
  }

  function scanAdded(nodes, sel, fn) {
    for (const node of nodes) {
      if (!node || node.nodeType !== 1) continue;
      st.nodesProcessed++;
      if (node.matches(sel)) fn(node);
      else if (node.firstElementChild) {
        for (const child of node.querySelectorAll(sel)) {
          st.nodesProcessed++;
          fn(child);
        }
      }
    }
  }

  const ruleCardObs = new WeakMap();
  const ruleShadowObs = new WeakMap();

  function getCardObservers(rule) {
    let attrObs = ruleCardObs.get(rule);
    if (!attrObs) {
      attrObs = new MutationObserver((recs) => {
        st.callbackCount++;
        st.mutationsProcessed += recs.length;
        for (const rec of recs) {
          st.nodesProcessed++;
          if (rec.target?.nodeType === 1) scheduleCard(rec.target, rule);
        }
      });
      ruleCardObs.set(rule, attrObs);
      st.observerCount++;
    }
    let shadowObs = ruleShadowObs.get(rule);
    if (!shadowObs) {
      shadowObs = new MutationObserver((recs) => {
        st.callbackCount++;
        st.mutationsProcessed += recs.length;
        for (const rec of recs) {
          st.nodesProcessed++;
          const host = rec.target?.getRootNode?.()?.host;
          if (host) scheduleCard(host, rule);
        }
      });
      ruleShadowObs.set(rule, shadowObs);
      st.observerCount++;
    }
    return { attrObs, shadowObs };
  }

  function observeCard(card, rule) {
    if (!inVerifiedCardChain(card, rule)) return;
    cardRules.set(card, rule);
    const { attrObs, shadowObs } = getCardObservers(rule);
    if (!observed.has(card)) {
      observed.add(card);
      const attrs = extractAttrs(rule.hostMatchSelector);
      attrObs.observe(card, attrs.length ? { attributes: true, attributeFilter: attrs } : { attributes: true });
    }
    if (card.shadowRoot && !observed.has(card.shadowRoot)) {
      observed.add(card.shadowRoot);
      const attrs = extractAttrs(rule.shadowMatchSelector);
      if (!attrs.includes('class')) attrs.push('class');
      shadowObs.observe(card.shadowRoot, { childList: true, subtree: true, attributes: true, attributeFilter: attrs });
    }
    evaluateCard(card, rule);
  }

  function observeContainer(host, rule, depth) {
    if (!inContainerChain(host, rule, depth)) return;
    const sr = host.shadowRoot;
    if (!sr) return;
    if (depth === 0 && !topRootSet.has(host)) {
      topRootSet.add(host);
      topRoots.add(new WeakRef(host));
    }
    const nextIsCard = depth + 1 === rule.containerPath.length;
    const nextSel = nextIsCard ? rule.cardSelector : rule.containerPath[depth + 1];
    const visit = (el) => (nextIsCard ? observeCard(el, rule) : observeContainer(el, rule, depth + 1));

    if (!observed.has(sr)) {
      observed.add(sr);
      if (st.observedScopes.length < 32) {
        st.observedScopes.push(`${rule.containerPath[depth]}#shadowRoot`);
      }
      const obs = new MutationObserver((recs) => {
        st.callbackCount++;
        st.mutationsProcessed += recs.length;
        let sawRemoval = false;
        for (const rec of recs) {
          if (rec.removedNodes.length) sawRemoval = true;
          scanAdded(rec.addedNodes, nextSel, visit);
        }
        if (sawRemoval && hiddenCards.size) scheduleDetachedHiddenCards();
      });
      obs.observe(sr, { childList: true, subtree: !nextIsCard });
      st.observerCount++;
    }

    for (const el of sr.querySelectorAll(nextSel)) {
      st.nodesProcessed++;
      visit(el);
    }
  }

  const attachDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'attachShadow');
  if (attachDesc && typeof attachDesc.value === 'function') {
    const apply = Reflect.apply;
    Object.defineProperty(Element.prototype, 'attachShadow', {
      ...attachDesc,
      value: new Proxy(attachDesc.value, {
        apply(target, thisArg, argArray) {
          const sr = apply(target, thisArg, argArray);
          try {
            const entries = watchedTags.get(thisArg?.tagName?.toLowerCase());
            if (entries && sr?.mode === 'open') {
              st.attachShadowHits++;
              queueMicrotask(() => {
                for (const { rule, depth, isCard } of entries) {
                  if (isCard) {
                    if (inVerifiedCardChain(thisArg, rule)) observeCard(thisArg, rule);
                  } else if (inContainerChain(thisArg, rule, depth)) {
                    observeContainer(thisArg, rule, depth);
                  }
                }
              });
            }
          } catch {}
          return sr;
        },
      }),
    });
  }

  function startBootstrap() {
    for (const rule of rules) {
      for (const root of document.querySelectorAll(rule.containerPath[0])) {
        observeContainer(root, rule, 0);
      }
    }
    if (!document.documentElement) return;
    const topObs = new MutationObserver((recs) => {
      st.callbackCount++;
      st.mutationsProcessed += recs.length;
      let sawRemoval = false;
      for (const rec of recs) {
        if (rec.removedNodes.length) sawRemoval = true;
        for (const rule of rules) {
          scanAdded(rec.addedNodes, rule.containerPath[0], (el) => observeContainer(el, rule, 0));
        }
      }
      if (sawRemoval && topRoots.size) {
        let rootLeft = false;
        for (const ref of topRoots) {
          const root = ref.deref();
          if (!root || root.getRootNode() !== document) {
            topRoots.delete(ref);
            if (root) topRootSet.delete(root);
            rootLeft = true;
          }
        }
        if (rootLeft && hiddenCards.size) scheduleDetachedHiddenCards();
      }
    });
    topObs.observe(document.documentElement, { childList: true, subtree: true });
    st.observerCount++;
    st.observedScopes.push('documentElement(root-lifecycle)');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startBootstrap, { once: true });
  } else {
    startBootstrap();
  }
}
