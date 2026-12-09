function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidScalar(value) {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function assertValidRule(rule) {
  if (!isRecord(rule)) {
    throw new TypeError('Rule must be a plain object');
  }
  const { path, field, equals } = rule;
  if (
    !Array.isArray(path) ||
    path.length === 0 ||
    !path.every(segment => typeof segment === 'string' && segment.length > 0)
  ) {
    throw new TypeError('Rule path must be a non-empty array of non-empty strings');
  }
  if (typeof field !== 'string' || field.length === 0) {
    throw new TypeError('Rule field must be a non-empty string');
  }
  if (!isValidScalar(equals)) {
    throw new TypeError('Rule equals must be a string, boolean, or finite number');
  }
}

function matchesItem(item, field, equals) {
  return isRecord(item) && Object.hasOwn(item, field) && item[field] === equals;
}

/**
 * Pure, zero-dependency JSON cleaner.
 *
 * Locates an array at `rule.path` (string segments, e.g. ['items'] or ['data', 'items'])
 * and removes object elements whose own property `rule.field` strictly equals `rule.equals`.
 *
 * Returns the original `input` reference when no items are removed, the path is missing,
 * or any traversed field has an unexpected type. When items are removed, copies only the
 * changed array and its ancestor objects along `rule.path`.
 *
 * @template T
 * @param {T} input
 * @param {{ path: readonly string[], field: string, equals: string | boolean | number }} rule
 * @returns {T}
 */
export function cleanJson(input, rule) {
  assertValidRule(rule);

  const { path, field, equals } = rule;
  let current = input;

  for (let i = 0; i < path.length; i += 1) {
    const segment = path[i];
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return input;
    }
    current = current[segment];
  }

  if (!Array.isArray(current)) {
    return input;
  }

  let filtered = null;
  for (let i = 0; i < current.length; i += 1) {
    const item = current[i];
    if (matchesItem(item, field, equals)) {
      if (filtered === null) {
        filtered = current.slice(0, i);
      }
    } else if (filtered !== null) {
      filtered.push(item);
    }
  }

  if (filtered === null) {
    return input;
  }

  // Collect ancestors only when the result actually needs a copy.
  const ancestors = [];
  current = input;
  for (const segment of path) {
    ancestors.push(current);
    current = current[segment];
  }

  let next = filtered;
  for (let i = path.length - 1; i >= 0; i -= 1) {
    next = { ...ancestors[i], [path[i]]: next };
  }

  return next;
}
