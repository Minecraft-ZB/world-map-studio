/**
 * Zero-dependency recursive object sanitizer (`src/schema/sanitize.ts`)
 *
 * Strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * without pulling Zod into lightweight offline runtime bundles.
 */

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface SanitizeResult<T = unknown> {
  value: T;
  strippedPaths: string[];
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deeply clones an arbitrary parsed value while stripping any own
 * `__proto__`, `constructor`, or `prototype` keys at every nesting depth.
 */
export function sanitizeUnsafeObject<T = unknown>(input: T): SanitizeResult<T> {
  const strippedPaths: string[] = [];

  const walk = (node: unknown, currentPath: string): unknown => {
    if (Array.isArray(node)) {
      return node.map((item, idx) => walk(item, `${currentPath}[${idx}]`));
    }
    if (isPlainRecord(node)) {
      const clean: Record<string, unknown> = {};
      for (const key of Object.getOwnPropertyNames(node)) {
        const nextPath = currentPath ? `${currentPath}.${key}` : key;
        if (UNSAFE_OBJECT_KEYS.has(key)) {
          strippedPaths.push(nextPath);
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (!descriptor || !descriptor.enumerable) {
          continue;
        }
        Object.defineProperty(clean, key, {
          value: walk(descriptor.value, nextPath),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return clean;
    }
    return node;
  };

  return {
    value: walk(input, '') as T,
    strippedPaths,
  };
}
