// Element hiding: content script, registered for every http(s) frame except paused sites.
//
// Generic element hiding lists have tens of thousands of selectors, nearly all of them
// requiring an id or a class. Instead of injecting all of them into every page, this script
// collects the ids and class names that occur in the frame and sends the new ones to the
// background worker, which injects only the selectors that can match. The first message
// (sent at document start) also gets the site rules and the generic rules that need no id or
// class. Later DOM changes are batched: at most one message per BATCH_MS.
(() => {
  const BATCH_MS = 100;
  const seenIds = new Set();
  const seenClasses = new Set();
  let ids = [];
  let classes = [];
  let first = true;
  let timer = 0;
  let lastSent = -Infinity;
  let observer;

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
    for (const element of root.querySelectorAll('[id],[class]')) note(element);
  }

  function send() {
    timer = 0;
    if (!first && ids.length === 0 && classes.length === 0) return;
    const message = { type: 'cosmetic', first, ids, classes };
    first = false;
    ids = [];
    classes = [];
    lastSent = performance.now();
    chrome.runtime.sendMessage(message).then(
      reply => {
        if (reply?.active === false) stop();
      },
      () => stop(),
    );
  }

  function schedule() {
    if (timer || !observer) return;
    timer = setTimeout(send, Math.max(0, lastSent + BATCH_MS - performance.now()));
  }

  function stop() {
    observer?.disconnect();
    observer = undefined;
    clearTimeout(timer);
    timer = 0;
  }

  observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        note(record.target);
      } else {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) scan(node);
        }
      }
    }
    if (ids.length > 0 || classes.length > 0) schedule();
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['id', 'class'] });
  if (document.documentElement) scan(document.documentElement);
  send();
})();
