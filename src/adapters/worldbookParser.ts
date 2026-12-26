/**
 * World Map Studio — Unified SillyTavern V2/V3 Worldbook Parser
 * (`src/adapters/worldbookParser.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / third-party dependencies.
 * Single canonical parser shared by `worldbookGeoIndexer.ts` and `aiVisionClient.ts`:
 *  - Supports SillyTavern V2/V3 JSON (`entries` dict or array, root-level numeric dict,
 *    `character_book.entries`, `data.character_book.entries`), generic JSON arrays,
 *    Markdown (`#` headings / `[Category]` blocks), and plain-text `.txt` files.
 *  - Strictly filters disabled entries (`disable: true` / `disabled: true` / `enabled: false`)
 *    so deleted/muted lore NEVER leaks into AI Vision OCR hints or map/city generators.
 *  - Never falls through to plain-text parsing on malformed JSON-shaped input.
 *  - Strips inline SillyTavern macros (`{{user}}`, `{{char}}`, `{{random::...}}`, `{{//...}}`),
 *    HTML/XML comments (`<!-- ... -->`), and wrapper tags (`<details>`, `<world_info>`, etc.).
 *  - Uses `isUnsafeObjectKey` from `../schema/sanitize` to block prototype-pollution keys.
 */

import { isUnsafeObjectKey } from '../schema/sanitize';

export interface ParsedWorldbookEntry {
  uid: string;
  order: number;
  title: string;
  keys: string[];
  secondaryKeys: string[];
  content: string;
  /** Cleaned content with inline ST macros, comments, and XML/HTML wrapper tags removed. */
  cleanContent: string;
  disabled: boolean;
}

export type ParsedWorldbookSourceFormat =
  | 'sillytavern-json'
  | 'json-array'
  | 'markdown'
  | 'plain-text';

export interface ParsedWorldbookResult {
  sourceFormat: ParsedWorldbookSourceFormat;
  rawEntries: ParsedWorldbookEntry[];
  /** Only active (non-disabled) entries. */
  activeEntries: ParsedWorldbookEntry[];
  disabledCount: number;
  parseError?: string;
}

const REGEX_KEY_RE = /^\/.+\/[gimsuy]*$/;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const ST_COMMENT_MACRO_RE = /\{\{\/\/[\s\S]*?\}\}/g;
const ST_SET_DROP_MACRO_RE =
  /\{\{(?:setvar|addvar|setglobalvar|addglobalvar|decvar|incvar|trim|noop|comment)::[^}]*\}\}/gi;
const ST_INLINE_MACRO_RE = /\{\{[^{}]{0,120}\}\}/g;
const WRAPPER_TAG_RE =
  /<\/?(?:details|summary|world_info|lorebook|entry|context|background|setting|note|notes|spoiler|style|script|div|span|p|br|hr|section|article|aside|header|footer|font|b|i|u|em|strong|small|sup|sub|blockquote|pre|code|table|thead|tbody|tr|th|td|ul|ol|li|h[1-6])(?:\s[^<>]{0,200})?>/gi;
const COORD_HINT_RE =
  /[（(]\s*(?:0(?:\.\d+)?|1(?:\.0+)?)\s*[,，]\s*(?:0(?:\.\d+)?|1(?:\.0+)?)\s*[）)]|\bx\s*[=:]\s*(?:0(?:\.\d+)?|1(?:\.0+)?)/i;

/**
 * Strips inline SillyTavern macros (`{{user}}`, `{{// comment}}`, `{{setvar::...}}`),
 * HTML/XML comments (`<!-- ... -->`), and wrapper tags from worldbook entry text
 * while preserving readable prose and line structure.
 */
export function stripInlineWorldbookMarkup(text: string): string {
  if (!text) return '';
  let out = text;
  if (out.includes('<!--')) {
    out = out.replace(HTML_COMMENT_RE, ' ');
  }
  if (out.includes('{{')) {
    out = out
      .replace(ST_COMMENT_MACRO_RE, '')
      .replace(ST_SET_DROP_MACRO_RE, '')
      .replace(ST_INLINE_MACRO_RE, '');
  }
  if (out.includes('<')) {
    out = out
      .replace(/<style\b[\s\S]*?<\/style>/gi, '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(WRAPPER_TAG_RE, (tag) => (/^<(?:\/?(?:p|div|li|tr|h[1-6])|br\b|hr\b)/i.test(tag) ? '\n' : ''));
  }
  if (out.indexOf('\n') < 0) {
    return out.trim();
  }
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Returns true if a raw SillyTavern V2/V3 lorebook entry object is marked disabled.
 */
export function isWorldbookEntryDisabled(rec: Record<string, unknown>): boolean {
  if (rec.disable === true || rec.disabled === true) return true;
  if (rec.enabled === false) return true;
  if (typeof rec.disable === 'string' && rec.disable.trim().toLowerCase() === 'true') return true;
  if (typeof rec.enabled === 'string' && rec.enabled.trim().toLowerCase() === 'false') return true;
  return false;
}

/**
 * Extracts safe plain-text keywords from a SillyTavern key field (`key`/`keys`/`keysecondary`/`secondary_keys`).
 * Skips complex regex patterns; for simple literal alternation regexes like `/王都|帝都/i`,
 * extracts the plain literal branches safely.
 */
export function normalizeWorldbookKeysField(
  val: unknown,
  options?: { expandSimpleRegexKeys?: boolean },
): string[] {
  const expandRegex = options?.expandSimpleRegexKeys !== false;
  const out: string[] = [];
  const pushToken = (tok: string): void => {
    const trimmed = tok.trim();
    if (!trimmed) return;
    if (REGEX_KEY_RE.test(trimmed)) {
      if (!expandRegex) return;
      const lastSlash = trimmed.lastIndexOf('/');
      const body = trimmed.slice(1, lastSlash);
      // Extract plain literal branches only (no regex metacharacters except `|`)
      if (body && /^[A-Za-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\s|·\-_]+$/.test(body)) {
        for (const alt of body.split('|')) {
          const cleanAlt = alt.trim();
          if (cleanAlt.length >= 2) out.push(cleanAlt);
        }
      }
      return;
    }
    const cleaned = stripInlineWorldbookMarkup(trimmed);
    if (cleaned) out.push(cleaned);
  };

  const handleString = (s: string): void => {
    const trimmed = s.trim();
    if (!trimmed) return;
    // Check full regex key BEFORE splitting on `|` so `/iron|castle/i` is never split!
    if (REGEX_KEY_RE.test(trimmed)) {
      pushToken(trimmed);
      return;
    }
    for (const part of trimmed.split(/[\r\n,，、;；|]+/)) {
      pushToken(part);
    }
  };

  if (typeof val === 'string') {
    handleString(val);
  } else if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === 'string') {
        handleString(item);
      }
    }
  }
  return out;
}

function isLikelyEntryRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    'content' in rec ||
    'comment' in rec ||
    'key' in rec ||
    'keys' in rec ||
    'uid' in rec ||
    'description' in rec
  );
}

function unwrapEntriesContainer(node: unknown): unknown[] | null {
  if (Array.isArray(node)) return node;
  if (node && typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    const ownKeys = Object.keys(rec).filter((k) => !isUnsafeObjectKey(k));
    if (ownKeys.length === 0) return [];
    const values = ownKeys.map((k) => rec[k]);
    if (values.some((v) => isLikelyEntryRecord(v))) {
      return values;
    }
  }
  return null;
}

/**
 * Extracts raw SillyTavern entry objects from V2/V3 lorebook JSON shapes:
 *  - `{ entries: { "0": {...}, ... } }`
 *  - `{ entries: [{...}, ...] }`
 *  - `{ character_book: { entries: ... } }`
 *  - `{ data: { character_book: { entries: ... } } }`
 *  - Root-level entry dictionary `{ "0": { uid, comment, content }, ... }`
 */
export function extractSillyTavernEntryObjects(root: Record<string, unknown>): unknown[] | null {
  if ('entries' in root) {
    const direct = unwrapEntriesContainer(root.entries);
    if (direct !== null) return direct;
  }
  const charBook = root.character_book;
  if (charBook && typeof charBook === 'object' && !Array.isArray(charBook)) {
    const nested = unwrapEntriesContainer((charBook as Record<string, unknown>).entries);
    if (nested !== null) return nested;
  }
  const dataNode = root.data;
  if (dataNode && typeof dataNode === 'object' && !Array.isArray(dataNode)) {
    const dataBook = (dataNode as Record<string, unknown>).character_book;
    if (dataBook && typeof dataBook === 'object' && !Array.isArray(dataBook)) {
      const nested = unwrapEntriesContainer((dataBook as Record<string, unknown>).entries);
      if (nested !== null) return nested;
    }
  }

  // Root-level dictionary export (`{ "0": { uid, comment, content }, "1": ... }`)
  const ownKeys = Object.keys(root).filter((k) => !isUnsafeObjectKey(k));
  if (ownKeys.length > 0) {
    const entryLikeCount = ownKeys.reduce(
      (sum, k) => (isLikelyEntryRecord(root[k]) ? sum + 1 : sum),
      0,
    );
    if (entryLikeCount > 0 && entryLikeCount >= ownKeys.length * 0.6) {
      return ownKeys.map((k) => root[k]);
    }
  }

  return null;
}

function toParsedEntry(
  obj: Record<string, unknown>,
  fallbackIdx: number,
  options?: ParseWorldbookOptions,
): ParsedWorldbookEntry {
  const uidVal = obj.uid ?? obj.id;
  const uid =
    typeof uidVal === 'string' && uidVal.trim()
      ? uidVal.trim()
      : typeof uidVal === 'number' && Number.isFinite(uidVal)
        ? String(uidVal)
        : `entry_${fallbackIdx}`;

  // Use explicit `order` / `insertion_order` ONLY — never fall back to SillyTavern's `position` slot enum!
  const orderVal = obj.order ?? obj.insertion_order;
  const order =
    typeof orderVal === 'number' && Number.isFinite(orderVal) ? orderVal : fallbackIdx;

  const rawTitle =
    [obj.comment, obj.name, obj.title, obj.label].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )?.trim() ?? '';

  const rawContent =
    [obj.content, obj.description, obj.text, obj.body].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )?.trim() ?? '';

  const keyOpts = { expandSimpleRegexKeys: options?.expandSimpleRegexKeys !== false };
  const keys = [
    ...normalizeWorldbookKeysField(obj.key, keyOpts),
    ...normalizeWorldbookKeysField(obj.keys, keyOpts),
    ...normalizeWorldbookKeysField(obj.aliases, keyOpts),
  ];
  const secondaryKeys = [
    ...normalizeWorldbookKeysField(obj.keysecondary, keyOpts),
    ...normalizeWorldbookKeysField(obj.secondary_keys, keyOpts),
  ];

  const cleanContent = stripInlineWorldbookMarkup(rawContent);
  const title = stripInlineWorldbookMarkup(rawTitle) || keys[0] || `条目 ${fallbackIdx + 1}`;

  return {
    uid,
    order,
    title,
    keys,
    secondaryKeys,
    content: rawContent,
    cleanContent,
    disabled: isWorldbookEntryDisabled(obj),
  };
}

function splitMarkdownOrPlainText(
  rawText: string,
): { sourceFormat: 'markdown' | 'plain-text'; rawEntries: ParsedWorldbookEntry[] } {
  const lines = rawText.split(/\r?\n/);
  const hasMdHeadings = lines.some((l) => /^#{1,4}\s+\S/.test(l));
  const hasBracketSections = lines.some((l) => /^[[【][^\]】]{1,24}[\]】]\s*\S/.test(l));

  const rawEntries: ParsedWorldbookEntry[] = [];
  let curTitle = '';
  let curLines: string[] = [];
  let idx = 0;

  const flush = (): void => {
    const content = curLines.join('\n').trim();
    if (!curTitle && !content) return;
    const cleanContent = stripInlineWorldbookMarkup(content);
    rawEntries.push({
      uid: `txt_${idx}`,
      order: idx,
      title: stripInlineWorldbookMarkup(curTitle) || `段落 ${idx + 1}`,
      keys: curTitle ? [stripInlineWorldbookMarkup(curTitle)] : [],
      secondaryKeys: [],
      content,
      cleanContent,
      disabled: false,
    });
    idx += 1;
    curTitle = '';
    curLines = [];
  };

  if (hasMdHeadings || hasBracketSections) {
    for (const line of lines) {
      const mdMatch = /^#{1,4}\s+(.+?)\s*#*$/.exec(line);
      const bracketMatch = !mdMatch ? /^([[【][^\]】]{1,24}[\]】]\s*.+?)\s*$/.exec(line) : null;
      if (mdMatch) {
        flush();
        curTitle = mdMatch[1].trim();
      } else if (bracketMatch && !COORD_HINT_RE.test(line)) {
        flush();
        curTitle = bracketMatch[1].trim();
      } else {
        curLines.push(line);
      }
    }
    flush();
    return { sourceFormat: hasMdHeadings ? 'markdown' : 'plain-text', rawEntries };
  }

  const blocks = rawText
    .split(/\r?\n\s*\r?\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  for (const block of blocks) {
    const blockLines = block.split(/\r?\n/);
    const firstLine = blockLines[0].trim();
    const title =
      firstLine.length <= 42 && !COORD_HINT_RE.test(firstLine)
        ? firstLine
        : `世界书片段 ${idx + 1}`;
    const body =
      title === firstLine && blockLines.length > 1
        ? blockLines.slice(1).join('\n').trim()
        : block;
    const cleanContent = stripInlineWorldbookMarkup(body);
    rawEntries.push({
      uid: `txt_${idx}`,
      order: idx,
      title: stripInlineWorldbookMarkup(title) || `世界书片段 ${idx + 1}`,
      keys: [],
      secondaryKeys: [],
      content: body,
      cleanContent,
      disabled: false,
    });
    idx += 1;
  }

  return { sourceFormat: 'plain-text', rawEntries };
}

/**
 * Parses a SillyTavern V2/V3 JSON lorebook, generic JSON entry array, Markdown,
 * or plain-text worldbook into normalized active/raw entry lists.
 *
 * Strictly refuses to fall through into plain-text parsing when input is JSON-shaped
 * (starts with `{`/`[` or has a `.json` filename) and fails `JSON.parse`.
 */
export interface ParseWorldbookOptions {
  /** When false, skip `/.../flags` regex keys completely instead of expanding literal branches (default true). */
  expandSimpleRegexKeys?: boolean;
}

export function parseWorldbookText(
  rawText: string,
  fileName?: string,
  options?: ParseWorldbookOptions,
): ParsedWorldbookResult {
  const cleaned = typeof rawText === 'string' ? rawText.replace(/^\uFEFF/, '').trim() : '';
  const looksJsonName = Boolean(fileName && /\.json$/i.test(fileName.trim()));
  const looksJsonContent = cleaned.startsWith('{') || cleaned.startsWith('[');

  if (!cleaned) {
    return {
      sourceFormat: looksJsonName ? 'sillytavern-json' : 'plain-text',
      rawEntries: [],
      activeEntries: [],
      disabledCount: 0,
    };
  }

  if (looksJsonContent || looksJsonName) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch (err) {
      return {
        sourceFormat: 'sillytavern-json',
        rawEntries: [],
        activeEntries: [],
        disabledCount: 0,
        parseError: `世界书 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (Array.isArray(parsed)) {
      const rawEntries = parsed
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .map((obj, idx) => toParsedEntry(obj, idx, options));
      const activeEntries = rawEntries.filter((e) => !e.disabled);
      return {
        sourceFormat: 'json-array',
        rawEntries,
        activeEntries,
        disabledCount: rawEntries.length - activeEntries.length,
      };
    }

    if (parsed && typeof parsed === 'object') {
      const root = parsed as Record<string, unknown>;
      const stList = extractSillyTavernEntryObjects(root);
      if (stList !== null) {
        const rawEntries = stList
          .filter(
            (item): item is Record<string, unknown> =>
              Boolean(item) && typeof item === 'object' && !Array.isArray(item),
          )
          .map((obj, idx) => toParsedEntry(obj, idx, options));
        const activeEntries = rawEntries.filter((e) => !e.disabled);
        return {
          sourceFormat: 'sillytavern-json',
          rawEntries,
          activeEntries,
          disabledCount: rawEntries.length - activeEntries.length,
        };
      }
      // Valid JSON object without recognizable lorebook entries: do NOT feed raw JSON syntax to plain-text parser!
      return {
        sourceFormat: 'sillytavern-json',
        rawEntries: [],
        activeEntries: [],
        disabledCount: 0,
        parseError: '未在 JSON 对象中识别出合法的 SillyTavern 世界书条目集合（entries / character_book）。',
      };
    }

    return {
      sourceFormat: 'sillytavern-json',
      rawEntries: [],
      activeEntries: [],
      disabledCount: 0,
      parseError: '世界书 JSON 根节点不是对象或数组。',
    };
  }

  const mdResult = splitMarkdownOrPlainText(cleaned);
  return {
    sourceFormat: mdResult.sourceFormat,
    rawEntries: mdResult.rawEntries,
    activeEntries: mdResult.rawEntries,
    disabledCount: 0,
  };
}
