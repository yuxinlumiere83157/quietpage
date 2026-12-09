// Translations for the popup and the options page (chrome.i18n, _locales/*/messages.json).

/** The message for `key`, with `$1`… replaced by `substitutions`; the key itself if missing. */
export function t(key, ...substitutions) {
  return chrome.i18n.getMessage(key, substitutions.map(String)) || key;
}

/**
 * Fills elements marked with `data-i18n` (text) and `data-i18n-title` /
 * `data-i18n-placeholder` / `data-i18n-aria-label` (attributes).
 */
export function localize(root = document) {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  for (const element of root.querySelectorAll('[data-i18n]')) element.textContent = t(element.dataset.i18n);
  for (const attribute of ['title', 'placeholder', 'aria-label']) {
    const dataKey = 'i18n' + attribute.replace(/(^|-)(\w)/g, (_, __, c) => c.toUpperCase());
    for (const element of root.querySelectorAll(`[data-i18n-${attribute}]`)) {
      element.setAttribute(attribute, t(element.dataset[dataKey]));
    }
  }
}
