export const UNCATEGORIZED = 'uncategorized';

// Lowercase ASCII letters, digits and hyphens. Must start with a letter or digit.
const CATEGORY_RE = /^[a-z0-9](?:[a-z0-9-]{0,31})$/;

/**
 * Normalize a requested category name. Returns null when the name is not usable
 * as a directory segment.
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeCategoryName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().toLowerCase();
  if (!CATEGORY_RE.test(name)) return null;
  return name;
}

/**
 * Resolve a requested category against the operator-managed whitelist.
 * Unknown or malformed names fall back to uncategorized; a category is never
 * created implicitly from an incoming email.
 * @param {unknown} requested
 * @param {Set<string>} knownNames
 * @returns {{ category: string, requested: string | null }}
 */
export function resolveCategory(requested, knownNames) {
  const raw = typeof requested === 'string' ? requested.trim().slice(0, 64) : '';
  const normalized = normalizeCategoryName(raw);
  if (normalized && knownNames.has(normalized)) {
    return { category: normalized, requested: raw || null };
  }
  return { category: UNCATEGORIZED, requested: raw || null };
}
