/**
 * Strips illegal XML 1.0 control characters before escaping the 5 XML entities
 * (REND-14).
 */
export function escapeXmlSafe(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Sanitizes an SVG element ID while avoiding collisions when non-ASCII
 * characters (e.g., CJK names) are stripped (REND-14).
 */
export function sanitizeSvgIdSafe(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  const prefixed = /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
  if (cleaned === raw) {
    return prefixed;
  }
  let h = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefixed}_${(h >>> 0).toString(36)}`;
}
