// Element hiding: content script, registered for every http(s) frame except paused sites.
//
// Generic element hiding lists have tens of thousands of selectors, nearly all of them
// requiring an id or a class. Instead of injecting all of them into every page, this script
// collects the ids and class names that occur in the frame and sends the new ones to the
// background worker, which injects only the selectors that can match. The first message
// (sent at document start) also gets the site rules and the generic rules that need no id or
// class. After that, at most one message is sent per BATCH_MS:
// - while the document is loading, each tick reads the elements parsed since the last tick
//   from a live collection (the parser adds elements in document order). A MutationObserver
//   here would create a record for every parsed node, which measurably delays the load
//   event (see tests/perf/compare.mjs);
// - at the first tick after DOMContentLoaded, a MutationObserver takes over (added nodes, id
//   and class changes) and one full scan picks up anything scripts inserted or changed
//   elsewhere while the page loaded. Doing this in the tick rather than in the
//   DOMContentLoaded handler keeps it out of the way of the page's own handlers and its load
//   event. Observer records are processed at the next tick, not in the observer callback.
(() => {
  const BATCH_MS = 100;
  const ID_OR_CLASS = '[id],[class]';
  const seenIds = new Set();
  const seenClasses = new Set();
  const parsed = document.getElementsByTagName('*');
  let ids = [];
  let classes = [];
  let records = [];
  let first = true;
  let loading = document.readyState === 'loading';
  let catchUp = false;
  let stopped = false;
  let cursor = 0;
  let timer = 0;
  let lastTick = -Infinity;

  function note(element) {
    const id = element.id;
    if (typeof id === 'string' && id !== '') {
      const key = id.toLowerCase();
      if (!seenIds.has(key)) {
        seenIds.add(key);
        ids.push(key);
      }
    }
    const list = element.classList;
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const key = list[i].toLowerCase();
      if (!seenClasses.has(key)) {
        seenClasses.add(key);
        classes.push(key);
      }
    }
  }

  function scan(root) {
    note(root);
    if (root.firstElementChild === null) return;
    for (const element of root.querySelectorAll(ID_OR_CLASS)) note(element);
  }

  function collect() {
    if (loading) {
      for (; cursor < parsed.length; cursor++) note(parsed[cursor]);
      return;
    }
    const batch = records.concat(observer.takeRecords());
    records = [];
    for (const record of batch) {
      if (record.type === 'attributes') {
        note(record.target);
      } else {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) scan(node);
        }
      }
    }
  }

  function send() {
    const message = { type: 'cosmetic', first, ids, classes };
    first = false;
    ids = [];
    classes = [];
    chrome.runtime.sendMessage(message).then(
      reply => {
        if (reply?.active === false) stop();
      },
      () => stop(),
    );
  }

  function tick() {
    clearTimeout(timer);
    timer = 0;
    lastTick = performance.now();
    if (catchUp) {
      catchUp = false;
      observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['id', 'class'] });
      if (document.documentElement) scan(document.documentElement);
    }
    collect();
    if (first || ids.length > 0 || classes.length > 0) send();
    if (loading) schedule();
  }

  function schedule() {
    if (timer || stopped) return;
    timer = setTimeout(tick, Math.max(0, lastTick + BATCH_MS - performance.now()));
  }

  function stop() {
    stopped = true;
    observer.disconnect();
    records = [];
    clearTimeout(timer);
    timer = 0;
  }

  const observer = new MutationObserver(batch => {
    for (const record of batch) records.push(record);
    schedule();
  });

  function loaded() {
    loading = false;
    catchUp = true;
    schedule();
  }

  if (loading) {
    document.addEventListener('DOMContentLoaded', loaded, { once: true });
  } else {
    catchUp = true;
  }
  tick();
})();
