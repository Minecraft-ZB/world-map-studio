/**
 * World Map Studio — URL Launch Mode Parser & Builder
 *
 * Pure TypeScript, zero React dependencies.
 * Safely parses and constructs launch URLs for `editor`, `viewer`, and `embed` modes.
 */

import {
  ALL_LAYER_IDS,
  ALL_THEME_IDS,
  type AppMode,
  type EmbedControlsMode,
  type LayerId,
  type LayerVisibility,
  type ThemeId,
  type UrlLaunchOptions,
} from '../schema';

export const ALL_APP_MODES = ['editor', 'viewer', 'embed'] as const;
export const ALL_EMBED_CONTROLS_MODES = ['minimal', 'none'] as const;
export const ALL_SUPPORTED_LOCALES = ['zh-CN', 'en-US'] as const;

const APP_MODE_SET = new Set<string>(ALL_APP_MODES);
const CONTROLS_SET = new Set<string>(ALL_EMBED_CONTROLS_MODES);
const THEME_SET = new Set<string>(ALL_THEME_IDS);
const LAYER_SET = new Set<string>(ALL_LAYER_IDS);

const MAX_SEED_LENGTH = 256;
const MAX_ID_LENGTH = 128;

/**
 * Strictly normalizes an HTTP/HTTPS origin string.
 * Rejects wildcard (`*`), `null`, non-HTTP(S) schemes, paths, queries, and fragments.
 * Tolerates an optional trailing slash (`https://example.org/` -> `https://example.org`).
 */
export function normalizeOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.origin || parsed.origin === 'null') {
    return null;
  }
  if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
    return null;
  }

  return parsed.origin;
}

function parseLayerList(raw: string | null): LayerId[] | undefined {
  if (!raw) {
    return undefined;
  }
  const result: LayerId[] = [];
  const seen = new Set<string>();
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!trimmed || !LAYER_SET.has(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed as LayerId);
  }
  return result.length > 0 ? result : undefined;
}

function parseLocale(raw: string | null): 'zh-CN' | 'en-US' {
  if (!raw) {
    return 'zh-CN';
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'en-us' || normalized === 'en') {
    return 'en-US';
  }
  if (normalized === 'zh-cn' || normalized === 'zh') {
    return 'zh-CN';
  }
  return 'zh-CN';
}

function parseSafeIdentifier(raw: string | null, maxLength: number): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) {
    return undefined;
  }
  return trimmed;
}

function safeCreateSearchParams(search: string): URLSearchParams {
  const cleaned = search.startsWith('?') ? search.slice(1) : search;
  try {
    return new URLSearchParams(cleaned);
  } catch {
    // Fallback manual parser in case of exotic runtime errors
    const params = new URLSearchParams();
    for (const part of cleaned.split('&')) {
      if (!part) continue;
      const eqIdx = part.indexOf('=');
      const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
      const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
      try {
        params.append(decodeURIComponent(rawKey), decodeURIComponent(rawVal));
      } catch {
        // Silently ignore malformed percent sequences
      }
    }
    return params;
  }
}

/**
 * Parses URL search parameters into strongly-typed `UrlLaunchOptions`.
 * Never throws on malformed, unknown, or unsafe parameters — invalid values
 * gracefully degrade to safe defaults.
 */
export function parseUrlLaunchOptions(search?: string): UrlLaunchOptions {
  const rawSearch =
    typeof search === 'string'
      ? search
      : typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? window.location.search
        : '';

  const params = safeCreateSearchParams(rawSearch);

  const rawMode = params.get('mode')?.trim().toLowerCase() ?? '';
  const mode: AppMode = APP_MODE_SET.has(rawMode) ? (rawMode as AppMode) : 'editor';

  const seed = parseSafeIdentifier(params.get('seed'), MAX_SEED_LENGTH);

  const rawTheme = params.get('theme')?.trim() ?? '';
  const theme: ThemeId | undefined = THEME_SET.has(rawTheme)
    ? (rawTheme as ThemeId)
    : undefined;

  const layers = parseLayerList(params.get('layers'));
  const hideLayers = parseLayerList(params.get('hideLayers'));
  const focus = parseSafeIdentifier(params.get('focus'), MAX_ID_LENGTH);
  const snapshot = parseSafeIdentifier(params.get('snapshot'), MAX_ID_LENGTH);

  const rawControls = params.get('controls')?.trim().toLowerCase() ?? '';
  const controls: EmbedControlsMode = CONTROLS_SET.has(rawControls)
    ? (rawControls as EmbedControlsMode)
    : 'minimal';

  const parentOrigin = normalizeOrigin(params.get('parentOrigin')) ?? undefined;
  const locale = parseLocale(params.get('locale'));

  const options: UrlLaunchOptions = {
    mode,
    controls,
    locale,
  };

  if (seed !== undefined) options.seed = seed;
  if (theme !== undefined) options.theme = theme;
  if (layers !== undefined) options.layers = layers;
  if (hideLayers !== undefined) options.hideLayers = hideLayers;
  if (focus !== undefined) options.focus = focus;
  if (snapshot !== undefined) options.snapshot = snapshot;
  if (parentOrigin !== undefined) options.parentOrigin = parentOrigin;

  return options;
}

/**
 * Applies URL `layers` (whitelist) and `hideLayers` (denylist) overrides onto a
 * base `LayerVisibility` record without mutating the input.
 */
export function applyUrlLayerVisibility(
  base: LayerVisibility,
  options: Pick<UrlLaunchOptions, 'layers' | 'hideLayers'>,
): LayerVisibility {
  const next: LayerVisibility = { ...base };

  if (options.layers && options.layers.length > 0) {
    const allowed = new Set<LayerId>(options.layers);
    for (const layerId of ALL_LAYER_IDS) {
      next[layerId] = allowed.has(layerId);
    }
  }

  if (options.hideLayers && options.hideLayers.length > 0) {
    for (const layerId of options.hideLayers) {
      if (LAYER_SET.has(layerId)) {
        next[layerId] = false;
      }
    }
  }

  return next;
}

/**
 * Builds a clean launch URL for World Map Studio from a relative or absolute `baseUrl`
 * and a partial `UrlLaunchOptions` bag. Preserves any existing query parameters and
 * hash fragment on `baseUrl`, and silently ignores invalid option values.
 */
export function buildLaunchUrl(
  baseUrl: string,
  options: Partial<UrlLaunchOptions> = {},
): string {
  const safeBase = typeof baseUrl === 'string' && baseUrl.length > 0 ? baseUrl : './';

  // Split hash first, then existing query string so relative URLs stay relative
  const hashIdx = safeBase.indexOf('#');
  const beforeHash = hashIdx >= 0 ? safeBase.slice(0, hashIdx) : safeBase;
  const hashPart = hashIdx >= 0 ? safeBase.slice(hashIdx) : '';

  const queryIdx = beforeHash.indexOf('?');
  const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const existingQuery = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : '';

  const params = safeCreateSearchParams(existingQuery);

  if (options.mode && APP_MODE_SET.has(options.mode)) {
    params.set('mode', options.mode);
  }
  if (options.seed !== undefined) {
    const safeSeed = parseSafeIdentifier(options.seed, MAX_SEED_LENGTH);
    if (safeSeed) {
      params.set('seed', safeSeed);
    }
  }
  if (options.theme && THEME_SET.has(options.theme)) {
    params.set('theme', options.theme);
  }
  if (options.layers && options.layers.length > 0) {
    const valid = options.layers.filter((id) => LAYER_SET.has(id));
    const deduped = Array.from(new Set(valid));
    if (deduped.length > 0) {
      params.set('layers', deduped.join(','));
    }
  }
  if (options.hideLayers && options.hideLayers.length > 0) {
    const valid = options.hideLayers.filter((id) => LAYER_SET.has(id));
    const deduped = Array.from(new Set(valid));
    if (deduped.length > 0) {
      params.set('hideLayers', deduped.join(','));
    }
  }
  if (options.focus !== undefined) {
    const safeFocus = parseSafeIdentifier(options.focus, MAX_ID_LENGTH);
    if (safeFocus) {
      params.set('focus', safeFocus);
    }
  }
  if (options.snapshot !== undefined) {
    const safeSnapshot = parseSafeIdentifier(options.snapshot, MAX_ID_LENGTH);
    if (safeSnapshot) {
      params.set('snapshot', safeSnapshot);
    }
  }
  if (options.controls && CONTROLS_SET.has(options.controls)) {
    params.set('controls', options.controls);
  }
  if (options.parentOrigin !== undefined) {
    const normalized = normalizeOrigin(options.parentOrigin);
    if (normalized) {
      params.set('parentOrigin', normalized);
    }
  }
  if (options.locale === 'zh-CN' || options.locale === 'en-US') {
    params.set('locale', options.locale);
  }

  const serializedQuery = params.toString();
  return serializedQuery ? `${pathPart}?${serializedQuery}${hashPart}` : `${pathPart}${hashPart}`;
}
