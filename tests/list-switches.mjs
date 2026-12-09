// Switches the block lists on or off through the real options page.
//
// The site replays check the site rules alone. EasyList's own element hiding rules for
// msn.com and trademe.co.nz are broader than the site rules (for example `[id^="nativead"]`
// and `.tm-display-s-listing__cards-flex:has(tm-sponsored-listings-tag)`) and hide some of the
// counterexamples that the site rules must leave visible, so the replays switch the lists off
// first unless they are run with --keep-lists.

/**
 * `session` needs `navigate(url)` (resolves after the load event) and `evaluate(expression)`
 * (awaits promises, returns by value) on a page session of the browser.
 */
export async function setAllListsEnabled(session, on) {
  await session.navigate('chrome://extensions/');
  const id = await session.evaluate(
    "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
  );
  if (!id) throw new Error('Quietpage extension must be installed');
  await session.navigate(`chrome-extension://${id}/options.html`);
  const inputs = "[...document.querySelectorAll('#lists input[data-ruleset]')]";
  const stored = ruleset => `chrome.storage.local.get('settings').then(s => s.settings?.lists?.[${JSON.stringify(ruleset)}])`;
  await waitUntil(session, `${inputs}.length > 0`);
  const rulesets = await session.evaluate(`${inputs}.map(input => input.dataset.ruleset)`);
  for (const ruleset of rulesets) {
    const input = `document.querySelector('#lists input[data-ruleset=${ruleset}]')`;
    if (await session.evaluate(`${input}.checked`) !== on) await session.evaluate(`${input}.click()`);
    await waitUntil(session, `${stored(ruleset)}.then(value => value === ${on})`);
  }
  return rulesets;
}

async function waitUntil(session, expression, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await session.evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timeout waiting for: ${expression}`);
}
