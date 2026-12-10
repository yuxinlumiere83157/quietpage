// Block lists of this build, filled in by build.mjs: one entry per static list ruleset,
// as { ruleset, name, homepage, license, defaultEnabled, rules, allowRuleIds, cosmetic?, strict? };
// `cosmetic` and `strict` are the paths of the list's element hiding data and strict blocking
// hosts, when it has any.
export const LISTS = /* LISTS */ [];

// Tracking parameter removal of this build, filled in by build.mjs: { ruleset, params }, where
// `params` is the number of parameter names in its single redirect rule; null without it.
export const TRACKING_PARAMS = /* TRACKING_PARAMS */ null;
