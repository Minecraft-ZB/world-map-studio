/**
 * World Map Studio — Pure Security & Prototype-Pollution Sanitization Helpers
 *
 * ZERO `zod`, ZERO React, ZERO DOM dependencies.
 * Safe to import from headless engine, bridge, runtime, adapters, and generators.
 */

export const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const SAFE_DATA_IMAGE_URL_REGEX =
  /^data:image\/(png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_HTTP_OR_RELATIVE_URL_REGEX = /^(https?:\/\/|\/(?!\/)|\.\.?\/)/i;
const SAFE_BLOB_PREVIEW_URL_REGEX =
  /^blob:(?:https?:\/\/|null\/|nodedata:)[^\s<>"']+$/i;
const DANGEROUS_SCHEME_REGEX =
  /^\s*(javascript|vbscript|data:text\/html|data:application\/|data:image\/svg\+xml)/i;

export interface SanitizeResult<T = unknown> {
  value: T;
  strippedPaths: string[];
}

export function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deeply clones an arbitrary parsed value while stripping any own
 * `__proto__`, `constructor`, or `prototype` keys at every nesting depth.
 * Includes cycle protection to prevent stack overflow on malformed in-memory objects.
 */
export function sanitizeUnsafeObject<T = unknown>(input: T): SanitizeResult<T> {
  const strippedPaths: string[] = [];
  const activeStack = new WeakSet<object>();

  const walk = (node: unknown, currentPath: string): unknown => {
    if (node === null || typeof node !== 'object') {
      return node;
    }
    if (activeStack.has(node)) {
      strippedPaths.push(`${currentPath || '$'}[Circular]`);
      return undefined;
    }

    if (Array.isArray(node)) {
      activeStack.add(node);
      try {
        return node.map((item, idx) => walk(item, `${currentPath}[${idx}]`));
      } finally {
        activeStack.delete(node);
      }
    }

    if (isPlainRecord(node)) {
      activeStack.add(node);
      try {
        const clean: Record<string, unknown> = {};
        const keys = Object.getOwnPropertyNames(node);
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i];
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
      } finally {
        activeStack.delete(node);
      }
    }

    return node;
  };

  return {
    value: walk(input, '') as T,
    strippedPaths,
  };
}

/**
 * Validates that an asset URL uses a safe scheme (https/http, single-slash or dot relative path,
 * or allowlisted raster image base64 data URL). Explicitly blocks `javascript:`, `vbscript:`,
 * `data:text/html`, `data:application/`, `data:image/svg+xml`, and protocol-relative `//`.
 */
export function isSafeAssetUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0) {
    return false;
  }
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.startsWith('//')) {
    return false;
  }
  if (DANGEROUS_SCHEME_REGEX.test(trimmed)) {
    return false;
  }
  return (
    SAFE_DATA_IMAGE_URL_REGEX.test(trimmed) ||
    SAFE_HTTP_OR_RELATIVE_URL_REGEX.test(trimmed)
  );
}

/**
 * Extends `isSafeAssetUrl` to also accept ephemeral `blob:` preview URLs.
 */
export function isSafePreviewUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0) {
    return false;
  }
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.startsWith('//')) {
    return false;
  }
  if (DANGEROUS_SCHEME_REGEX.test(trimmed)) {
    return false;
  }
  return isSafeAssetUrl(trimmed) || SAFE_BLOB_PREVIEW_URL_REGEX.test(trimmed);
}
