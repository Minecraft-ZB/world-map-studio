/**
 * World Map Studio — SillyTavern Worldbook JSON/Markdown Parser, Noise Filtering & Anchor/Route Extraction
 *
 * Pure TypeScript, zero DOM / React dependencies.
 */

import type { RouteKind } from '../../schema';
import {
  type WorldbookCategoryBucket,
  type WorldbookAnchorKind,
  type WorldbookIndexedEntry,
  type WorldbookNormalizedAnchor,
  type WorldbookExtractedRoute,
  type WorldbookCanvasScaleInfo,
  type WorldbookMacroReliefCue,
  type WorldbookSpeedHint,
  type WorldbookGeoIndex,
  GENERIC_SECTION_STOPWORDS,
  GENERIC_NON_PLACE_WORDS,
  MINOR_SETTLEMENT_ANCHOR_KINDS,
  nowMs,
  round2,
  round4,
  normalizeNameKey,
  parseLocaleNumber,
  stripParentheticalTags,
} from './types';

/* -------------------------------------------------------------------------- */
/* 2. Precompiled Generic Patterns & Dictionaries (Zero Private Content)      */
/* -------------------------------------------------------------------------- */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SYSTEM_TITLE_PREFIX_RE =
  /^\s*[[【(（]\s*(?:系统|规则|指令|提示词|提示|状态栏|属性栏|变量|前端|美化|正则|脚本|模板|预设|更新日志|作者说明|注意事项|写作规则|输出格式|思维链|角色卡说明|mvu|ooc|system|rules?|prompt|regex|script|ui|hud|status|meta|config|template|changelog)\b[^\]】)）]*[\]】)）]/i;

const SYSTEM_TITLE_KEYWORD_RE =
  /(?:状态栏|属性栏|任务栏|状态面板|提示词|写作规则|写作要求|输出格式|输出规则|格式说明|格式要求|规则说明|注意事项|作者说明|更新日志|思维链|防抢话|系统提示|系统设定|系统指令|系统规则|变量模板|变量更新|前端美化|正则脚本|美化代码|界面代码|样式表|\bmvu\b|\booc\b|\bcot\b|\bregex\b|\bsystem\s*prompt\b|\bstatus\s*bar\b|\bchangelog\b)/i;

const CODE_OR_RULE_CONTENT_RE =
  /(?:<!doctype\s+html|<style\b|<script\b|<div\s+class=|_\.set\(|UpdateVariable|stat_data|\{\{setvar::|\{\{getvar::|@keyframes\s)/i;

const GEO_CONTENT_SIGNAL_RE =
  /(?:大陆|山脉|高原|平原|森林|沙漠|沼泽|海域|海洋|河流|湖泊|王国|帝国|联邦|共和国|行省|城市|王都|首都|港口|要塞|街区|地标|城墙|航线|商路|坐标|海拔|公里|\bkm\b|terrain|polity|city|landmark|transport|mountain|river|kingdom|empire)/i;

const EXPLICIT_PREFIX_RE =
  /^\s*(?:[[【(（]\s*([^\]】)）]{1,24})\s*[\]】)）]\s*[:：\-—·]?\s*|([A-Za-z\u4e00-\u9fff]{2,18})\s*[:：]\s+)/;

const BUCKET_PREFIX_RULES: ReadonlyArray<{
  bucket: WorldbookCategoryBucket;
  pattern: RegExp;
}> = [
  {
    bucket: 'terrain',
    pattern:
      /^(?:世界地形|自然地形|自然地理|地形地貌|地形|地理|地貌|山川|水系|海域|气候|大陆|地图总览|世界地图|总图|坐标索引|地形总览|自然环境|terrain|geography|topography|climate|continent|world\s*map|nature)$/i,
  },
  {
    bucket: 'polities',
    pattern:
      /^(?:国家与地区|国家与势力|政权与势力|国家|政权|势力|地区|区域|王国|帝国|联邦|共和国|公国|城邦|行省|州郡|领地|阵营|政治|国度|polity|polities|nation|nations|realm|realms|faction|factions|kingdom|empire|region|regions|province|provinces)$/i,
  },
  {
    bucket: 'cities',
    pattern:
      /^(?:城市与街区|城市与城镇|城镇与聚落|城市|城镇|都城|王都|帝都|首都|街区|城区|市区|聚落|村镇|港口|要塞|city|cities|town|towns|settlement|settlements|district|districts|urban|capital|capitals)$/i,
  },
  {
    bucket: 'landmarks',
    pattern:
      /^(?:建筑与地标|地标与建筑|建筑|地标|景点|遗迹|场所|设施|名胜|机构|公会|学院|神殿|王宫|城堡|酒馆|旅店|landmark|landmarks|building|buildings|location|locations|poi|site|sites|monument|monuments|ruin|ruins)$/i,
  },
  {
    bucket: 'transport',
    pattern:
      /^(?:交通与方位|交通与路线|交通|路线|航线|商路|路网|里程|距离|方位|铁路|运河|旅行|行军|速度|航运|transport|transportation|route|routes|travel|transit|logistics|distance|corridor|navigation)$/i,
  },
];

const BUCKET_SEMANTIC_RULES: ReadonlyArray<{
  bucket: Exclude<WorldbookCategoryBucket, 'other'>;
  regex: RegExp;
}> = [
  {
    bucket: 'transport',
    regex:
      /(?:↔|->|→|⇄|里程|航线|商路|官道|铁路|干线|日行程|天行程|航程|驿道|交通网|通行时间|速度参考|km\/[天日h]|公里\/[天日]|transport|route|travel\s*time|maritime|overland)/gi,
  },
  {
    bucket: 'cities',
    regex:
      /(?:街区|外城|内城|外环|中环|内环|宫城|城墙|城门|市集|商业区|居民区|贫民窟|贵族区|港区|城市布局|城区|城郭|大道|广场|主街|city|district|ward|quarter|wall\s*ring|boulevard)/gi,
  },
  {
    bucket: 'landmarks',
    regex:
      /(?:大厅|高塔|宫殿|教堂|圣殿|神庙|学院|图书馆|档案馆|公会|酒馆|旅店|客栈|工坊|铁匠铺|黑市|兵营|卫戍|医馆|医院|车站|空港|遗迹|地标|纪念碑|坐落于|位于.*区|landmark|tower|palace|cathedral|guild|tavern|inn|academy|ruin)/gi,
  },
  {
    bucket: 'polities',
    regex:
      /(?:王国|帝国|共和国|联邦|公国|城邦|政权|疆域|边境|国境|行省|州郡|自治领|统治|政体|议会|王室|皇室|首都为|领土|外交|军制|kingdom|empire|republic|federation|realm|polity|province|border)/gi,
  },
  {
    bucket: 'terrain',
    regex:
      /(?:山脉|高原|平原|盆地|沙漠|戈壁|森林|雨林|针叶林|沼泽|湿地|冻土|苔原|冰原|雪山|大河|流域|湖泊|海峡|海湾|大洋|群岛|半岛|西高东低|东高西低|北高南低|南高北低|海拔|地势|洋流|季风|mountain|plateau|forest|desert|swamp|river|ocean|elevation)/gi,
  },
];

const PIXEL_DIM_RE =
  /(?:画布|尺寸|分辨率|底图|原图|地图|图片|canvas|size|resolution|image)?[^\n\d]{0,14}(\d{3,5})\s*[×xX*]\s*(\d{3,5})\s*(像素|px|pixels?)?/i;

const KM_PER_PX_RE =
  /(\d+(?:[.,]\d+)?)\s*(?:km|公里|千米)\s*[/／每]\s*(?:像素|px|pixel)/i;

const PX_TO_KM_RE =
  /1\s*(?:像素|px|pixel)\s*[=≈约:]\s*(\d+(?:[.,]\d+)?)\s*(?:km|公里|千米)/i;

const SPAN_WIDTH_KM_RE =
  /(?:东西跨度|东西宽|东西长|东西向|横向跨度|全图宽|地图宽|总宽|e-w\s*span|width)[^\n\d]{0,14}([\d,]+(?:\.\d+)?)\s*(?:km|公里|千米)/i;

const SPAN_HEIGHT_KM_RE =
  /(?:南北跨度|南北高|南北长|南北向|纵向跨度|全图高|地图高|总高|n-s\s*span|height)[^\n\d]{0,14}([\d,]+(?:\.\d+)?)\s*(?:km|公里|千米)/i;

const COORD_PAIR_RE =
  /[（(]\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*[,，]\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*[）)]|\bx\s*[=:]\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*[,，;\s]+\s*y\s*[=:]\s*(0(?:\.\d+)?|1(?:\.0+)?)/i;

const SECTION_ANCHOR_HEADING_RE =
  /^(?:[-*•·]\s*|#{1,6}\s*)?([^\s:：()（）[\]【】]{2,26})\s*[（(]\s*(?:共\s*)?\d+\s*(?:处|个|项)?\s*(?:坐标|锚点|点位|地标|地点)[^()（）]*[）)]\s*[:：]?\s*$/;

const ROUTE_ARROW_RE = /\s*(?:↔|<->|⇄|⇌|→|->|←|<-)\s*/;

const DISTANCE_KM_RE = /([\d,]+(?:\.\d+)?)\s*(?:km|公里|千米)/i;

const TRAVEL_DAYS_RE =
  /(\d+(?:\.\d+)?(?:\s*[-~～至到]\s*\d+(?:\.\d+)?)?\s*(?:天|日|小时|周|月|days?|hours?))/i;

const SPEED_HINT_RE =
  /(\d+(?:\.\d+)?(?:\s*[-~～至到]\s*\d+(?:\.\d+)?)?)\s*(?:km|公里|千米)\s*[/／每]\s*(天|日|小时|时|h|day|hour)/i;

function normalizeKeysField(val: unknown): string[] {
  const out: string[] = [];
  const pushToken = (tok: string) => {
    const trimmed = tok.trim();
    if (!trimmed) return;
    if (/^\/.+\/[gimsuy]*$/.test(trimmed)) return;
    out.push(trimmed);
  };
  if (typeof val === 'string') {
    for (const part of val.split(/[\r\n,，、;；|]+/)) {
      pushToken(part);
    }
  } else if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === 'string') {
        for (const part of item.split(/[\r\n,，、;；|]+/)) {
          pushToken(part);
        }
      }
    }
  }
  return out;
}

function isDisabledRawEntry(rec: Record<string, unknown>): boolean {
  if (rec.disable === true || rec.disabled === true) return true;
  if (rec.enabled === false) return true;
  return false;
}

function isSystemOrNoiseEntry(title: string, content: string): boolean {
  const trimmedTitle = title.trim();
  if (trimmedTitle) {
    if (SYSTEM_TITLE_PREFIX_RE.test(trimmedTitle)) return true;
    if (SYSTEM_TITLE_KEYWORD_RE.test(trimmedTitle)) return true;
  }
  const sample = content.slice(0, 600);
  if (CODE_OR_RULE_CONTENT_RE.test(sample) && !GEO_CONTENT_SIGNAL_RE.test(sample)) {
    return true;
  }
  return false;
}

function stripTitlePrefix(title: string): {
  prefixTag?: string;
  cleanTitle: string;
} {
  const trimmed = title.trim();
  const match = EXPLICIT_PREFIX_RE.exec(trimmed);
  if (!match) {
    return { cleanTitle: trimmed };
  }
  const tag = (match[1] ?? match[2] ?? '').trim();
  const rest = trimmed.slice(match[0].length).trim();
  if (!rest) {
    return { prefixTag: tag || undefined, cleanTitle: trimmed };
  }
  return {
    prefixTag: tag || undefined,
    cleanTitle: rest,
  };
}

function inferParentFromTitle(cleanTitle: string): string | undefined {
  // Pattern 1: "Name（属 Parent）" / "Name（属于 Parent）" / "Name(隶属 Parent)"
  const attrMatch = /[（(]\s*(?:属于?|隶属于?|位于|归属)\s*([^()（）,，;；]{2,20})\s*[）)]/.exec(
    cleanTitle,
  );
  if (attrMatch?.[1]) {
    return attrMatch[1].trim();
  }
  // Pattern 2: "Parent-Child" / "Parent·Child" / "Parent—Child"
  const dashMatch = /^([\u4e00-\u9fffA-Za-z0-9]{2,14})\s*[-—–·／/]\s*([^\s].{1,30})$/.exec(
    cleanTitle,
  );
  if (dashMatch?.[1]) {
    const candidate = dashMatch[1].trim();
    if (!GENERIC_SECTION_STOPWORDS.has(candidate) && !GENERIC_NON_PLACE_WORDS.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function classifyEntryBucket(
  rawTitle: string,
  prefixTag: string | undefined,
  keys: readonly string[],
  content: string,
): WorldbookCategoryBucket {
  if (prefixTag) {
    const normalizedTag = prefixTag.trim();
    for (const rule of BUCKET_PREFIX_RULES) {
      if (rule.pattern.test(normalizedTag)) {
        return rule.bucket;
      }
    }
  }

  // Fallback: semantic scoring on title (weight 3), keys (weight 2), content sample (weight 1)
  const scores: Record<Exclude<WorldbookCategoryBucket, 'other'>, number> = {
    terrain: 0,
    polities: 0,
    cities: 0,
    landmarks: 0,
    transport: 0,
  };

  const titleSample = rawTitle.slice(0, 120);
  const keySample = keys.slice(0, 12).join(' ');
  const contentSample = content.slice(0, 900);

  for (const rule of BUCKET_SEMANTIC_RULES) {
    const tHits = titleSample.match(rule.regex)?.length ?? 0;
    const kHits = keySample.match(rule.regex)?.length ?? 0;
    const cHits = contentSample.match(rule.regex)?.length ?? 0;
    scores[rule.bucket] = tHits * 3 + Math.min(kHits, 4) * 2 + Math.min(cHits, 12);
  }

  let bestBucket: WorldbookCategoryBucket = 'other';
  let bestScore = 1; // require >= 2 to leave 'other'
  const order: Array<Exclude<WorldbookCategoryBucket, 'other'>> = [
    'transport',
    'cities',
    'landmarks',
    'polities',
    'terrain',
  ];
  for (const b of order) {
    if (scores[b] > bestScore) {
      bestScore = scores[b];
      bestBucket = b;
    }
  }
  return bestBucket;
}

/* -------------------------------------------------------------------------- */
/* 4. Input Normalization (SillyTavern JSON Dict/Array, Markdown, Plain Text) */
/* -------------------------------------------------------------------------- */

interface RawWorldbookEntry {
  uid: string;
  order: number;
  title: string;
  keys: string[];
  secondaryKeys: string[];
  content: string;
  disabled: boolean;
}

function extractSillyTavernRawEntries(root: Record<string, unknown>): unknown[] | null {
  const unwrap = (node: unknown): unknown[] | null => {
    if (Array.isArray(node)) return node;
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      const ownKeys = Object.keys(rec).filter((k) => !FORBIDDEN_KEYS.has(k));
      if (ownKeys.length === 0) return [];
      const values = ownKeys.map((k) => rec[k]);
      const looksLikeEntries = values.some(
        (v) =>
          v &&
          typeof v === 'object' &&
          !Array.isArray(v) &&
          ('content' in (v as Record<string, unknown>) ||
            'comment' in (v as Record<string, unknown>) ||
            'key' in (v as Record<string, unknown>) ||
            'keys' in (v as Record<string, unknown>) ||
            'uid' in (v as Record<string, unknown>)),
      );
      if (looksLikeEntries) return values;
    }
    return null;
  };

  if ('entries' in root) {
    const direct = unwrap(root.entries);
    if (direct !== null) return direct;
  }
  const charBook = root.character_book;
  if (charBook && typeof charBook === 'object' && !Array.isArray(charBook)) {
    const nested = unwrap((charBook as Record<string, unknown>).entries);
    if (nested !== null) return nested;
  }
  const dataNode = root.data;
  if (dataNode && typeof dataNode === 'object' && !Array.isArray(dataNode)) {
    const dataBook = (dataNode as Record<string, unknown>).character_book;
    if (dataBook && typeof dataBook === 'object' && !Array.isArray(dataBook)) {
      const nested = unwrap((dataBook as Record<string, unknown>).entries);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function toRawEntryFromObject(obj: Record<string, unknown>, fallbackIdx: number): RawWorldbookEntry {
  const uidVal = obj.uid ?? obj.id;
  const uid =
    typeof uidVal === 'string' && uidVal.trim()
      ? uidVal.trim()
      : typeof uidVal === 'number' && Number.isFinite(uidVal)
        ? String(uidVal)
        : `entry_${fallbackIdx}`;

  const orderVal = obj.order ?? obj.insertion_order ?? obj.position;
  const order =
    typeof orderVal === 'number' && Number.isFinite(orderVal) ? orderVal : fallbackIdx;

  const title =
    [obj.comment, obj.name, obj.title, obj.label].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )?.trim() ?? '';

  const content =
    [obj.content, obj.description, obj.text, obj.body].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )?.trim() ?? '';

  const keys = [
    ...normalizeKeysField(obj.key),
    ...normalizeKeysField(obj.keys),
    ...normalizeKeysField(obj.aliases),
  ];
  const secondaryKeys = [
    ...normalizeKeysField(obj.keysecondary),
    ...normalizeKeysField(obj.secondary_keys),
  ];

  return {
    uid,
    order,
    title: title || keys[0] || `条目 ${fallbackIdx + 1}`,
    keys,
    secondaryKeys,
    content,
    disabled: isDisabledRawEntry(obj),
  };
}

function splitMarkdownOrPlainTextEntries(
  rawText: string,
): { format: 'markdown' | 'plain-text'; entries: RawWorldbookEntry[] } {
  const lines = rawText.split(/\r?\n/);
  const hasMdHeadings = lines.some((l) => /^#{1,4}\s+\S/.test(l));
  const hasBracketSections = lines.some((l) => /^[[【][^\]】]{1,24}[\]】]\s*\S/.test(l));

  const entries: RawWorldbookEntry[] = [];
  let curTitle = '';
  let curLines: string[] = [];
  let idx = 0;

  const flush = () => {
    const content = curLines.join('\n').trim();
    if (!curTitle && !content) return;
    entries.push({
      uid: `txt_${idx}`,
      order: idx,
      title: curTitle || `段落 ${idx + 1}`,
      keys: curTitle ? [curTitle] : [],
      secondaryKeys: [],
      content,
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
      } else if (bracketMatch && !COORD_PAIR_RE.test(line)) {
        flush();
        curTitle = bracketMatch[1].trim();
      } else {
        curLines.push(line);
      }
    }
    flush();
    return { format: hasMdHeadings ? 'markdown' : 'plain-text', entries };
  }

  // Fallback plain-text: split by blank lines into sections (or single entry if small)
  const blocks = rawText
    .split(/\r?\n\s*\r?\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  for (const block of blocks) {
    const blockLines = block.split(/\r?\n/);
    const firstLine = blockLines[0].trim();
    const title = firstLine.length <= 42 && !COORD_PAIR_RE.test(firstLine) ? firstLine : `世界书片段 ${idx + 1}`;
    const body = title === firstLine && blockLines.length > 1 ? blockLines.slice(1).join('\n').trim() : block;
    entries.push({
      uid: `txt_${idx}`,
      order: idx,
      title,
      keys: [],
      secondaryKeys: [],
      content: body,
      disabled: false,
    });
    idx += 1;
  }

  return { format: 'plain-text', entries };
}

/* -------------------------------------------------------------------------- */
/* 5. Zero-Cost Structured Extractors (Scale, Anchors, Relief, Routes, Speed) */
/* -------------------------------------------------------------------------- */

function extractScaleFromText(
  content: string,
  target: WorldbookCanvasScaleInfo,
): void {
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    if (
      !rawLine.includes('km') &&
      !rawLine.includes('KM') &&
      !rawLine.includes('公里') &&
      !rawLine.includes('千米') &&
      !rawLine.includes('像素') &&
      !rawLine.includes('px') &&
      !rawLine.includes('PX') &&
      !rawLine.includes('×')
    ) {
      continue;
    }

    const dimMatch = PIXEL_DIM_RE.exec(rawLine);
    if (dimMatch && (dimMatch[3] || /画布|尺寸|分辨率|底图|原图|地图|canvas|size|resolution/i.test(rawLine))) {
      const w = Number(dimMatch[1]);
      const h = Number(dimMatch[2]);
      if (w >= 256 && h >= 256 && w <= 65536 && h <= 65536) {
        if (!target.pixelWidth) target.pixelWidth = w;
        if (!target.pixelHeight) target.pixelHeight = h;
      }
    }

    const kmPerPxMatch = KM_PER_PX_RE.exec(rawLine) ?? PX_TO_KM_RE.exec(rawLine);
    if (kmPerPxMatch && !target.kmPerPx) {
      const val = parseLocaleNumber(kmPerPxMatch[1]);
      if (val !== undefined && val > 0 && val < 10_000) {
        target.kmPerPx = val;
      }
    }

    const widthSpanMatch = SPAN_WIDTH_KM_RE.exec(rawLine);
    if (widthSpanMatch && !target.spanWidthKm) {
      const val = parseLocaleNumber(widthSpanMatch[1]);
      if (val !== undefined && val > 0 && val < 5_000_000) {
        target.spanWidthKm = val;
      }
    }

    const heightSpanMatch = SPAN_HEIGHT_KM_RE.exec(rawLine);
    if (heightSpanMatch && !target.spanHeightKm) {
      const val = parseLocaleNumber(heightSpanMatch[1]);
      if (val !== undefined && val > 0 && val < 5_000_000) {
        target.spanHeightKm = val;
      }
    }

    if (dimMatch || kmPerPxMatch || widthSpanMatch || heightSpanMatch) {
      if (!target.rawNotes) target.rawNotes = [];
      if (target.rawNotes.length < 6) {
        target.rawNotes.push(rawLine.trim().slice(0, 120));
      }
    }
  }
}

function finalizeScaleInfo(info: WorldbookCanvasScaleInfo): WorldbookCanvasScaleInfo | undefined {
  if (info.pixelWidth && info.kmPerPx && !info.spanWidthKm) {
    info.spanWidthKm = Math.round(info.pixelWidth * info.kmPerPx);
  }
  if (info.pixelHeight && info.kmPerPx && !info.spanHeightKm) {
    info.spanHeightKm = Math.round(info.pixelHeight * info.kmPerPx);
  }
  if (info.spanWidthKm && info.pixelWidth && !info.kmPerPx) {
    info.kmPerPx = round4(info.spanWidthKm / info.pixelWidth);
  }
  if (
    info.pixelWidth ||
    info.pixelHeight ||
    info.kmPerPx ||
    info.spanWidthKm ||
    info.spanHeightKm
  ) {
    return info;
  }
  return undefined;
}

const ANCHOR_KIND_RULES: ReadonlyArray<{ kind: WorldbookAnchorKind; re: RegExp }> = [
  { kind: 'capital', re: /(?:首都|王都|帝都|国都|都城|皇城|首府|capital)/i },
  { kind: 'port', re: /(?:海港|商港|军港|港城|港口|良港|码头|port|harbor|harbour)/i },
  { kind: 'fortress', re: /(?:要塞|堡垒|关隘|雄关|边塞|军堡|卫所|城塞|fortress|fort|citadel|bastion)/i },
  { kind: 'airport', re: /(?:空港|飞艇港|机场|航空港|airport|airfield)/i },
  { kind: 'ruin', re: /(?:遗迹|废墟|古迹|遗址|古城址|ruin|ruins)/i },
  { kind: 'continent', re: /(?:主大陆|次大陆|大陆|板块|洲|continent|mainland)/i },
  { kind: 'polity', re: /(?:国家|政权|势力|王国|帝国|联邦|共和国|公国|城邦|政体|polity|realm|nation|kingdom|empire|federation|republic)/i },
  { kind: 'province', re: /(?:行省|自治领|行政区|州郡|大区|省|州|郡|province|duchy|prefecture|state)/i },
  { kind: 'taiga', re: /(?:针叶林|泰加林|寒林|松林|冷杉林|taiga|boreal)/i },
  { kind: 'tropical_forest', re: /(?:热带雨林|雨林|丛林|热带密林|rainforest|jungle)/i },
  { kind: 'forest', re: /(?:大森林|森林|林海|林地|树海|密林|绿林|forest|woods|woodland)/i },
  { kind: 'desert', re: /(?:大漠|沙漠|沙海|戈壁|荒漠|赤漠|沙丘|desert|dunes|wasteland)/i },
  { kind: 'wetland', re: /(?:沼泽|湿地|泥潭|水泽|泽地|红树林|swamp|marsh|wetland|bog|fen)/i },
  { kind: 'snow', re: /(?:冰原|雪原|冰川|极地|冰盖|永冻冰|glacier|snowfield|ice\s*sheet)/i },
  { kind: 'tundra', re: /(?:冻土|苔原|寒原|冻原|荒原|tundra|permafrost)/i },
  { kind: 'farmland', re: /(?:农田|粮仓|沃野|耕地|田园|农场|种植园|farmland|cropland|orchard)/i },
  { kind: 'basin', re: /(?:盆地|裂谷|大峡谷|峡谷|洼地|河谷|basin|valley|rift|canyon)/i },
  { kind: 'plains', re: /(?:大草原|平原|草原|牧场|草场|原野|plains|steppe|grassland|savanna|prairie)/i },
  { kind: 'plateau', re: /(?:高原|台地|高地|plateau|highland|mesa)/i },
  { kind: 'mountain', re: /(?:山脉|山系|雪山|火山|主峰|高峰|山峰|山岭|山口|山岳|mountain|peak|range|volcano)/i },
  { kind: 'hill', re: /(?:丘陵|岗地|山丘|高丘|hill|hills)/i },
  { kind: 'lake', re: /(?:大湖|内陆湖|咸水湖|淡水湖|湖泊|湖|lake|lagoon)/i },
  { kind: 'river', re: /(?:大河|河流|江河|河系|流域|运河|河口|三角洲|水系|river|estuary|delta|canal)/i },
  { kind: 'sea', re: /(?:大洋|海洋|海域|内海|海湾|海峡|洋|sea|ocean|bay|gulf|strait)/i },
  { kind: 'island', re: /(?:群岛|列岛|岛屿|海岛|半岛|island|archipelago|isle|peninsula)/i },
  { kind: 'village', re: /(?:村落|村庄|渔村|山村|哨站|营地|聚居点|village|hamlet|outpost)/i },
  { kind: 'town', re: /(?:城镇|小镇|市镇|集镇|矿镇|驿镇|重镇|town|borough)/i },
  { kind: 'city', re: /(?:大城|都市|城市|名城|古城|枢纽|城|city|metropolis)/i },
  { kind: 'landmark', re: /(?:地标|奇观|建筑|神殿|圣殿|学院|高塔|灯塔|大桥|landmark|monument|tower|temple)/i },
];

function classifyAnchorKind(
  rawCategory: string | undefined,
  name: string,
  summary: string | undefined,
  sectionKindHint?: WorldbookAnchorKind,
): WorldbookAnchorKind {
  // Priority 1: explicit bracket category tag
  if (rawCategory) {
    for (const rule of ANCHOR_KIND_RULES) {
      if (rule.re.test(rawCategory)) return rule.kind;
    }
  }

  // Priority 2: entity name suffix / keywords (check low-relief biomes/basins BEFORE mountain/plateau!)
  const cleanName = name.trim();
  if (/(?:帝国|王国|共和国|联邦|公国|汗国|酋长国|教国|联合体)$/.test(cleanName)) {
    return 'polity';
  }
  if (/(?:沙漠|大漠|戈壁|荒漠|赤漠|沙海|沙丘)$/.test(cleanName)) return 'desert';
  if (/(?:沼泽|湿地|水泽|泥潭)$/.test(cleanName)) return 'wetland';
  if (/(?:冰原|雪原|冰川)$/.test(cleanName)) return 'snow';
  if (/(?:冻土|苔原|寒原|冻原|荒原)$/.test(cleanName)) return 'tundra';
  if (/(?:盆地|峡谷|裂谷|谷地|洼地)$/.test(cleanName)) return 'basin';
  if (/(?:农田|粮仓|沃野)$/.test(cleanName)) return 'farmland';
  if (/(?:平原|大草原|草原|原野)$/.test(cleanName)) return 'plains';
  if (/(?:雨林|丛林)$/.test(cleanName)) return 'tropical_forest';
  if (/(?:针叶林|泰加林|松林)$/.test(cleanName)) return 'taiga';
  if (/(?:森林|林海|密林|树海)$/.test(cleanName)) return 'forest';
  if (/(?:沙海|沙漠|大漠|戈壁|荒漠|沙丘)/.test(cleanName) && !/(?:城|市|镇|村|堡|关|港)$/.test(cleanName)) {
    return 'desert';
  }
  if (/(?:盆地|沼泽|湿地|苔原|冻原|平原)/.test(cleanName) && !/(?:城|市|镇|村|堡|关|港)$/.test(cleanName)) {
    if (/盆地/.test(cleanName)) return 'basin';
    if (/沼泽|湿地/.test(cleanName)) return 'wetland';
    if (/苔原|冻原/.test(cleanName)) return 'tundra';
    return 'plains';
  }
  if (/(?:山脉|雪山|主峰|高峰|山峰|山岭|火山|峰|岭|山)$/.test(cleanName)) {
    return 'mountain';
  }
  if (/(?:高原|高地|台地)$/.test(cleanName)) return 'plateau';
  if (/(?:丘陵|山丘)$/.test(cleanName)) return 'hill';
  if (/(?:海峡|海湾|大洋|海洋|海域|内海|海|洋|湾)$/.test(cleanName)) return 'sea';
  if (/(?:湖泊|大湖|盐湖|湖)$/.test(cleanName)) return 'lake';
  if (/(?:大河|河流|江|河|运河|水道|水系)$/.test(cleanName)) return 'river';
  if (/(?:群岛|列岛|岛屿|半岛|岛)$/.test(cleanName)) return 'island';
  if (/(?:大陆|主大陆|次大陆)$/.test(cleanName)) return 'continent';
  if (/(?:港口|海港|商港|军港|港)$/.test(cleanName)) return 'port';
  if (/(?:要塞|关隘|雄关|堡垒|军堡|关|堡)$/.test(cleanName)) return 'fortress';
  if (/(?:空港|机场)$/.test(cleanName)) return 'airport';
  if (/(?:遗迹|废墟|遗址)$/.test(cleanName)) return 'ruin';
  if (/(?:村落|村庄|村)$/.test(cleanName)) return 'village';
  if (/(?:城镇|小镇|市镇|集镇|镇)$/.test(cleanName)) return 'town';
  if (/(?:王都|帝都|首都|皇城)$/.test(cleanName)) return 'capital';
  if (/(?:行省|省|州|郡)$/.test(cleanName)) return 'province';
  if (/(?:大城|城|市|都)$/.test(cleanName)) return 'city';

  // Priority 3: explicit cues in summary
  if (summary) {
    const shortSummary = summary.slice(0, 80);
    for (const rule of ANCHOR_KIND_RULES) {
      if (rule.re.test(shortSummary)) return rule.kind;
    }
  }

  // Priority 4: enclosing section hint
  if (sectionKindHint) return sectionKindHint;

  return 'other';
}

function detectSectionKindHint(heading: string): WorldbookAnchorKind | undefined {
  for (const rule of ANCHOR_KIND_RULES) {
    if (rule.re.test(heading)) return rule.kind;
  }
  return undefined;
}

function extractAnchorsFromEntry(
  entry: WorldbookIndexedEntry,
  out: WorldbookNormalizedAnchor[],
): void {
  const content = entry.content;
  // Fast pre-check: skip entries that clearly have no coordinate pairs
  if (
    !content.includes('0.') &&
    !content.includes('1.0') &&
    !content.includes('x=') &&
    !content.includes('X=')
  ) {
    return;
  }

  const lines = content.split(/\r?\n/);
  let currentSectionParent: string | undefined =
    entry.bucket === 'polities' ? stripParentheticalTags(entry.cleanTitle) : undefined;
  let currentSectionKindHint: WorldbookAnchorKind | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // 1. Check coordinate pair on this line
    const coordMatch = COORD_PAIR_RE.exec(trimmed);
    if (!coordMatch) {
      // Check if this line is a section heading such as "<PolityName>（12 处坐标锚点）:"
      const anchorHeadingMatch = SECTION_ANCHOR_HEADING_RE.exec(trimmed);
      if (anchorHeadingMatch?.[1]) {
        const heading = anchorHeadingMatch[1].trim();
        if (GENERIC_SECTION_STOPWORDS.has(heading)) {
          currentSectionParent = undefined;
          currentSectionKindHint = detectSectionKindHint(heading);
        } else {
          currentSectionParent = heading;
          currentSectionKindHint = undefined;
        }
        continue;
      }

      const mdOrBracketHeading =
        /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed) ??
        /^【([^】]{2,26})】\s*[:：]?$/.exec(trimmed) ??
        /^([^\s:：()（）[\]【】\-*•|]{2,20})\s*[:：]\s*$/.exec(trimmed);
      if (mdOrBracketHeading?.[1]) {
        const heading = stripParentheticalTags(mdOrBracketHeading[1]).trim();
        if (!heading) continue;
        if (GENERIC_SECTION_STOPWORDS.has(heading)) {
          currentSectionParent = undefined;
          currentSectionKindHint = detectSectionKindHint(heading);
        } else {
          const hint = detectSectionKindHint(heading);
          if (
            hint &&
            hint !== 'polity' &&
            hint !== 'province' &&
            hint !== 'continent' &&
            hint !== 'other'
          ) {
            currentSectionParent = undefined;
            currentSectionKindHint = hint;
          } else if (heading.length <= 20) {
            currentSectionParent = heading;
            currentSectionKindHint = undefined;
          }
        }
      }
      continue;
    }

    const rawX = coordMatch[1] ?? coordMatch[3];
    const rawY = coordMatch[2] ?? coordMatch[4];
    if (!rawX || !rawY) continue;
    // Guard against integer footnotes like `(0, 1)`: require at least one decimal point unless x=/y=
    if (!coordMatch[3] && !rawX.includes('.') && !rawY.includes('.')) continue;

    const nx = Number(rawX);
    const ny = Number(rawY);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) {
      continue;
    }

    const matchIdx = coordMatch.index;
    const prefixRaw = trimmed.slice(0, matchIdx).trim();
    const suffixRaw = trimmed.slice(matchIdx + coordMatch[0].length).trim();

    // Parse Markdown table rows (`| Name | Category | (0.12, 0.34) | Summary |`)
    let workingPrefix = prefixRaw;
    let rawCategory: string | undefined;
    let parentName: string | undefined;
    let summary: string | undefined;

    if (trimmed.startsWith('|') && workingPrefix.includes('|')) {
      const cells = workingPrefix
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean);
      if (cells.length >= 1) {
        workingPrefix = cells[0];
        if (cells.length >= 2) {
          rawCategory = cells[1];
        }
      }
      const suffixCells = suffixRaw
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean);
      if (suffixCells.length >= 1) {
        summary = suffixCells.join(' · ').slice(0, 160);
      }
    } else {
      // Strip leading list marker and bold markup
      workingPrefix = workingPrefix
        .replace(/^(?:[-*+•·]|#{1,6}|\d+[.、)）])\s+/, '')
        .replace(/\*\*/g, '')
        .trim();

      // Extract `[CategoryTag]` or `【CategoryTag】` in prefix
      const bracketTagPrefix = /[[【]\s*([^\]】]{1,20})\s*[\]】]/.exec(workingPrefix);
      if (bracketTagPrefix?.[1]) {
        rawCategory = bracketTagPrefix[1].trim();
        workingPrefix = workingPrefix.replace(bracketTagPrefix[0], ' ').trim();
      }

      // Extract explicit parent attribution `（属 ParentName）` / `(属于 ParentName)`
      const attrMatch =
        /[（(]\s*(?:属于?|隶属于?|位于|归属|from|in)\s*([^()（）,，;；]{1,24})\s*[）)]/i.exec(
          workingPrefix,
        );
      if (attrMatch?.[1]) {
        parentName = attrMatch[1].trim();
        workingPrefix = workingPrefix.replace(attrMatch[0], ' ').trim();
      }

      // Inspect any remaining parenthetical tag in prefix (e.g. `（首都）` or `（某省）`)
      const extraParen = /[（(]\s*([^()（）]{1,20})\s*[）)]/.exec(workingPrefix);
      if (extraParen?.[1]) {
        const inner = extraParen[1].trim();
        if (!rawCategory && ANCHOR_KIND_RULES.some((r) => r.re.test(inner))) {
          rawCategory = inner;
        } else if (!parentName && inner.length >= 2 && !/^\d+$/.test(inner)) {
          parentName = inner;
        }
        // Directional qualifiers distinguish separate ends of a feature.
        if (!/^(?:东|南|西|北|中|东北|西北|东南|西南|上游|下游|南段|北段)$/.test(inner)) {
          workingPrefix = workingPrefix.replace(extraParen[0], ' ').trim();
        }
      }

      // Extract optional `[Category]` & summary from suffix
      let cleanSuffix = suffixRaw.replace(/\*\*/g, '').trim().replace(/^\[px\s*[:：][^\]]*\]/i, '').trim();
      if (!rawCategory) {
        const bracketTagSuffix = /^[[【]\s*([^\]】]{1,20})\s*[\]】]/.exec(cleanSuffix);
        if (bracketTagSuffix?.[1]) {
          rawCategory = bracketTagSuffix[1].trim();
          cleanSuffix = cleanSuffix.slice(bracketTagSuffix[0].length).trim();
        }
      }
      if (!parentName) {
        const suffixAttr =
          /[（(]\s*(?:属于?|隶属于?|位于|归属)\s*([^()（）,，;；]{1,24})\s*[）)]/.exec(
            cleanSuffix,
          );
        if (suffixAttr?.[1]) {
          parentName = suffixAttr[1].trim();
        }
      }
      const colonIdx = cleanSuffix.search(/[:：—–|]/);
      const beforeColon = colonIdx >= 0 ? cleanSuffix.slice(0, colonIdx) : cleanSuffix;
      if (!rawCategory && beforeColon) {
        const parenInSuffix = /[（(]\s*([^()（）]{1,24})\s*[）)]/.exec(beforeColon);
        const catCandidate = parenInSuffix?.[1]?.trim() ?? beforeColon.trim();
        if (catCandidate && catCandidate.length <= 24 && ANCHOR_KIND_RULES.some((r) => r.re.test(catCandidate))) {
          rawCategory = catCandidate;
        }
      }
      if (colonIdx >= 0) {
        summary = cleanSuffix.slice(colonIdx + 1).trim().slice(0, 180);
      } else if (cleanSuffix.length > 0) {
        summary = cleanSuffix.replace(/^[,，;；、\s]+/, '').trim().slice(0, 180);
      }
    }

    const name = workingPrefix
      .replace(/^[:：\-—·\s]+|[:：\-—·\s]+$/g, '')
      .replace(/^[「『“"'`]+|[」』”"'`]+$/g, '')
      .trim();

    if (!name || name.length > 36 || /^\d+$/.test(name) || GENERIC_NON_PLACE_WORDS.has(name)) {
      continue;
    }

    const resolvedParent = parentName ?? currentSectionParent;
    const kind = classifyAnchorKind(rawCategory, name.replace(/[（(](?:[东南西北中]{1,2}|上游|下游|南段|北段)[）)]$/, ''), summary, currentSectionKindHint);

    out.push({
      name,
      kind,
      ...(rawCategory ? { rawCategory } : {}),
      nx: round4(nx),
      ny: round4(ny),
      ...(resolvedParent && normalizeNameKey(resolvedParent) !== normalizeNameKey(name)
        ? { parentName: resolvedParent }
        : {}),
      ...(summary ? { summary } : {}),
      ...(currentSectionParent ? { sectionName: currentSectionParent } : {}),
      sourceEntryUid: entry.uid,
    });
  }
}

function deduplicateAnchors(rawAnchors: readonly WorldbookNormalizedAnchor[]): WorldbookNormalizedAnchor[] {
  const byNameKind = new Map<string, WorldbookNormalizedAnchor>();
  const ordered: WorldbookNormalizedAnchor[] = [];

  for (const anchor of rawAnchors) {
    const nameKey = normalizeNameKey(anchor.name);
    if (!nameKey) continue;

    // Check if an existing anchor shares the same name (and same kind or very close position)
    const exactKey = `${nameKey}::${anchor.kind}`;
    let existing = byNameKind.get(exactKey);
    if (!existing) {
      existing = ordered.find(
        (item) =>
          normalizeNameKey(item.name) === nameKey &&
          Math.hypot(item.nx - anchor.nx, item.ny - anchor.ny) <= 0.015,
      );
    }

    if (existing) {
      // Enrich existing record when new duplicate carries better metadata
      if (existing.kind === 'other' && anchor.kind !== 'other') {
        existing.kind = anchor.kind;
      }
      if (!existing.rawCategory && anchor.rawCategory) {
        existing.rawCategory = anchor.rawCategory;
      }
      if (!existing.parentName && anchor.parentName) {
        existing.parentName = anchor.parentName;
      }
      if ((!existing.summary || existing.summary.length < 6) && anchor.summary) {
        existing.summary = anchor.summary;
      }
      continue;
    }

    const copy: WorldbookNormalizedAnchor = { ...anchor };
    byNameKind.set(exactKey, copy);
    ordered.push(copy);
  }

  return ordered;
}

const MACRO_RELIEF_PATTERNS: ReadonlyArray<{
  cue: string;
  re: RegExp;
  apply: (relief: WorldbookMacroReliefCue) => void;
}> = [
  {
    cue: '西高东低',
    re: /(?:西高东低|西高而东低|地势西高东低|west[- ]to[- ]east\s+slope)/i,
    apply: (r) => {
      r.westToEast = 0.22;
    },
  },
  {
    cue: '东高西低',
    re: /(?:东高西低|东高而西低|地势东高西低|east[- ]to[- ]west\s+slope)/i,
    apply: (r) => {
      r.westToEast = -0.22;
    },
  },
  {
    cue: '北高南低',
    re: /(?:北高南低|北高而南低|地势北高南低|north[- ]to[- ]south\s+slope)/i,
    apply: (r) => {
      r.northToSouth = 0.22;
    },
  },
  {
    cue: '南高北低',
    re: /(?:南高北低|南高而北低|地势南高北低|south[- ]to[- ]north\s+slope)/i,
    apply: (r) => {
      r.northToSouth = -0.22;
    },
  },
  {
    cue: '中央隆起/高原',
    re: /(?:中央隆起|中部高原|中部隆起|中间高四周低|中耸周低|中央高地|central\s+(?:highland|plateau|uplift))/i,
    apply: (r) => {
      r.centerUplift = 0.22;
    },
  },
  {
    cue: '中央盆地/内海',
    re: /(?:中央盆地|中部低洼|四周高中间低|内海盆地|central\s+(?:basin|inland\s*sea))/i,
    apply: (r) => {
      r.centerUplift = -0.16;
    },
  },
  {
    cue: '四周环海/海岛',
    re: /(?:四周环海|四面环海|三面临海|环海大陆|群岛世界|岛屿环绕|surrounded\s+by\s+(?:sea|ocean))/i,
    apply: (r) => {
      r.coastalRing = true;
    },
  },
];

function extractMacroReliefFromText(
  content: string,
  target: WorldbookMacroReliefCue,
  seenCues: Set<string>,
): void {
  for (const rule of MACRO_RELIEF_PATTERNS) {
    if (seenCues.has(rule.cue)) continue;
    if (rule.re.test(content)) {
      seenCues.add(rule.cue);
      target.matchedCues.push(rule.cue);
      rule.apply(target);
    }
  }
}

function classifyRouteKindFromText(segment: string): RouteKind | null {
  if (/(?:浮海|海上|水上)列车/.test(segment)) return 'sea_lane';
  if (
    /(?:空运|飞空艇|浮空艇|飞艇|空艇|航飞|航空|空路|空航|空中|飞舟|飞船|龙骑|飞行|飞机|flight|airship|zeppelin|air\s*lane|aviation|aerial)/i.test(
      segment,
    )
  ) {
    return 'air_lane';
  }
  if (/(?:铁路|铁道|火车|蒸汽列车|魔导列车|列车|轨交|轻轨|高铁|rail|train|railway)/i.test(segment)) {
    return 'railway';
  }
  if (
    /(?:海运|海路|海航|海上|航线|水路|河运|内河|渡海|跨海|帆船|商船|客船|货船|轮船|海船|航船|船运|渡船|运河船|船|海道|maritime|sea\s*lane|ship|boat|ferry|voyage|waterway|riverboat)/i.test(
      segment,
    )
  ) {
    return 'sea_lane';
  }
  if (
    /(?:陆路|公路|官道|大道|商道|马车|驿道|步行|徒步|骑马|驼队|商队|山道|车队|陆行|road|overland|highway|caravan|land|wagon|foot)/i.test(
      segment,
    )
  ) {
    return 'road';
  }
  return null;
}

function cleanRouteEndpoint(raw: string): string {
  let s = raw
    .replace(/^(?:[-*+•·]|#{1,6}|\d+[.、)）])\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/^\|+\s*|\s*\|+$/g, '')
    .trim();
  s = stripParentheticalTags(s);
  s = s.replace(/^[「『“"'`]+|[」』”"'`]+$/g, '').trim();
  s = s.replace(/^[:：,，;；—–\-\s]+|[:：,，;；—–\-\s]+$/g, '').trim();
  return s;
}

function extractRoutesAndSpeedHints(
  entry: WorldbookIndexedEntry,
  routesOut: WorldbookExtractedRoute[],
  speedHintsOut: WorldbookSpeedHint[],
): void {
  const content = entry.content;
  const hasRouteCue =
    content.includes('↔') ||
    content.includes('→') ||
    content.includes('->') ||
    content.includes('⇄') ||
    content.includes('⇌') ||
    content.includes('km') ||
    content.includes('公里');
  if (!hasRouteCue) return;

  const lines = content.split(/\r?\n/);
  let currentSpeedSectionUnit: string | null = null;
  const speedSectionHeaderRe =
    /[（(]\s*(?:km|公里|千米)\s*[/／每]\s*(天|日|小时|时|h|day|hour)\s*[）)]/i;
  const speedRowNumberRe =
    /^([^0-9:：|｜\t]{1,26})[\s:：|｜\t]+(\d+(?:\.\d+)?(?:\s*[-~～至到]\s*\d+(?:\.\d+)?)?)(?:\s*(?:km|公里|千米))?/i;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. Speed reference lines (e.g. "- 商队马车：35-45 km/天" or section-header "(km/天)" table rows)
    const speedMatch = SPEED_HINT_RE.exec(line);
    if (speedMatch && !ROUTE_ARROW_RE.test(line)) {
      const prefix = line
        .slice(0, speedMatch.index)
        .replace(/^(?:[-*+•·]|\d+[.、)）])\s+/, '')
        .replace(/[:：≈约\s]+$/, '')
        .trim();
      const modeLabel = stripParentheticalTags(prefix) || '常规交通';
      const unit = speedMatch[2].toLowerCase();
      const rawRange = speedMatch[1];
      const nums = rawRange.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      const avg = nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : undefined;
      const kmPerDay =
        avg !== undefined
          ? unit === '小时' || unit === '时' || unit === 'h' || unit === 'hour'
            ? Math.round(avg * 10)
            : Math.round(avg)
          : undefined;

      speedHintsOut.push({
        mode: modeLabel.slice(0, 28),
        routeKind: classifyRouteKindFromText(line) ?? undefined,
        speedText: `${rawRange} km/${speedMatch[2]}`,
        ...(kmPerDay !== undefined ? { kmPerDay } : {}),
      });
      continue;
    }

    if (!ROUTE_ARROW_RE.test(line)) {
      const headerUnitMatch = speedSectionHeaderRe.exec(line);
      if (headerUnitMatch && !/\d/.test(line)) {
        currentSpeedSectionUnit = headerUnitMatch[1];
        continue;
      }
      if (/^(?:#{1,6}\s+|【.*】$|(?:主要|常见|城际|跨国)?(?:路线|航线|距离|里程表))/.test(line)) {
        currentSpeedSectionUnit = null;
      }
      if (currentSpeedSectionUnit) {
        const cleanRow = line
          .replace(/^(?:[-*+•·]|\d+[.、)）])\s+/, '')
          .replace(/^\|+\s*|\s*\|+$/g, '')
          .trim();
        const rowMatch = speedRowNumberRe.exec(cleanRow);
        if (rowMatch) {
          const modeLabel = stripParentheticalTags(rowMatch[1]).trim();
          const rawRange = rowMatch[2].trim();
          if (modeLabel && !GENERIC_NON_PLACE_WORDS.has(modeLabel)) {
            const unit = currentSpeedSectionUnit.toLowerCase();
            const nums = rawRange.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
            const avg = nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : undefined;
            const kmPerDay =
              avg !== undefined
                ? unit === '小时' || unit === '时' || unit === 'h' || unit === 'hour'
                  ? Math.round(avg * 10)
                  : Math.round(avg)
                : undefined;
            speedHintsOut.push({
              mode: modeLabel.slice(0, 28),
              routeKind: classifyRouteKindFromText(cleanRow) ?? undefined,
              speedText: `${rawRange} km/${currentSpeedSectionUnit}`,
              ...(kmPerDay !== undefined ? { kmPerDay } : {}),
            });
            continue;
          }
        }
      }
    }

    // 2. Intercity route lines (`<PlaceA> ↔ <PlaceB>` / `<PlaceA> -> <PlaceB>` / `<PlaceA> → <PlaceB>`)
    const arrowMatch = ROUTE_ARROW_RE.exec(line);
    if (!arrowMatch) continue;

    const leftPart = line.slice(0, arrowMatch.index);
    const rightPart = line.slice(arrowMatch.index + arrowMatch[0].length);

    const fromName = cleanRouteEndpoint(leftPart);
    if (!fromName || fromName.length > 26 || GENERIC_NON_PLACE_WORDS.has(fromName)) continue;

    // Split `rightPart` into destination place name vs metadata (distance/days/mode),
    // skipping any punctuation enclosed inside parentheses such as `（北—东海）`.
    let rawTo = rightPart;
    let metaText = '';
    let sepIdx = -1;
    let parenDepth = 0;
    for (let ci = 0; ci < rightPart.length; ci += 1) {
      const ch = rightPart[ci];
      if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
        parenDepth += 1;
      } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (
        parenDepth === 0 &&
        (ch === ':' || ch === '：' || ch === '|' || ch === '—' || ch === '–' || ch === '\t')
      ) {
        sepIdx = ci;
        break;
      }
    }
    if (sepIdx >= 0) {
      rawTo = rightPart.slice(0, sepIdx);
      metaText = rightPart.slice(sepIdx + 1).trim();
    } else {
      // Split at whitespace followed by distance/mode cue
      const spaceCue =
        /\s+(?=(?:约|共|全程|距|陆路|海运|海路|铁路|铁道|空运|飞艇|官道|水路|\d))/.exec(
          rightPart,
        );
      if (spaceCue) {
        rawTo = rightPart.slice(0, spaceCue.index);
        metaText = rightPart.slice(spaceCue.index).trim();
      } else {
        // Check trailing parenthetical containing travel metadata like `翡翠港（海运 5 天）`
        const trailingMetaParen = /[（(]([^()（）]*(?:km|公里|千米|天|日|小时|陆路|海运|海路|铁路|铁道|空运|飞艇)[^()（）]*)[）)]\s*$/i.exec(
          rightPart,
        );
        if (trailingMetaParen) {
          rawTo = rightPart.slice(0, trailingMetaParen.index);
          metaText = trailingMetaParen[1].trim();
        }
      }
    }

    const toName = cleanRouteEndpoint(rawTo);
    if (
      !toName ||
      toName.length > 26 ||
      GENERIC_NON_PLACE_WORDS.has(toName) ||
      normalizeNameKey(fromName) === normalizeNameKey(toName)
    ) {
      continue;
    }

    const lineDistMatch = DISTANCE_KM_RE.exec(metaText);
    const lineDistanceKm = lineDistMatch ? parseLocaleNumber(lineDistMatch[1]) : undefined;
    const lineDaysMatch = TRAVEL_DAYS_RE.exec(metaText);
    const lineTravelDays = lineDaysMatch ? lineDaysMatch[1].trim() : undefined;

    // Recognize multi-mode splits (`陆路 15天 ／ 海运 6天` or `铁路 / 公路`)
    const modeSegments = metaText
      // A slash inside the terrain field describes one journey (plain/bridge).
      .split(/[／/]+(?!\s*(?:桥梁|跨海桥|隧道|山地|山脉|平原|草原|沙漠|沼泽|峡谷|森林|丘陵|海峡|高原|冰原)(?:[／/｜|，\s]|$))/)
      .map((s) => s.trim())
      .filter(Boolean);

    const emittedKinds = new Set<RouteKind>();
    for (const seg of modeSegments) {
      const kind = classifyRouteKindFromText(seg);
      if (!kind || emittedKinds.has(kind)) continue;
      emittedKinds.add(kind);
      const segDist = DISTANCE_KM_RE.exec(seg);
      const segDays = TRAVEL_DAYS_RE.exec(seg);
      routesOut.push({
        fromName,
        toName,
        kind,
        distanceKm: (segDist ? parseLocaleNumber(segDist[1]) : undefined) ?? lineDistanceKm,
        travelDays: (segDays ? segDays[1].trim() : undefined) ?? lineTravelDays,
        summary: seg.slice(0, 120) || undefined,
        sourceEntryUid: entry.uid,
      });
    }

    if (emittedKinds.size === 0 && !/传送|跃迁|teleport/i.test(metaText)) {
      const inferredKind = classifyRouteKindFromText(metaText) ?? 'road';
      routesOut.push({
        fromName,
        toName,
        kind: inferredKind,
        distanceKm: lineDistanceKm,
        travelDays: lineTravelDays,
        summary: metaText.slice(0, 120) || undefined,
        sourceEntryUid: entry.uid,
      });
    }
  }
}

function deduplicateRoutes(rawRoutes: readonly WorldbookExtractedRoute[]): WorldbookExtractedRoute[] {
  const byKey = new Map<string, WorldbookExtractedRoute>();
  const ordered: WorldbookExtractedRoute[] = [];

  for (const r of rawRoutes) {
    const a = normalizeNameKey(r.fromName);
    const b = normalizeNameKey(r.toName);
    if (!a || !b || a === b) continue;
    const pairKey = a < b ? `${a}::${b}::${r.kind}` : `${b}::${a}::${r.kind}`;
    const existing = byKey.get(pairKey);
    if (existing) {
      if (existing.distanceKm === undefined && r.distanceKm !== undefined) {
        existing.distanceKm = r.distanceKm;
      }
      if (!existing.travelDays && r.travelDays) {
        existing.travelDays = r.travelDays;
      }
      if (!existing.summary && r.summary) {
        existing.summary = r.summary;
      }
      continue;
    }
    const copy: WorldbookExtractedRoute = { ...r };
    byKey.set(pairKey, copy);
    ordered.push(copy);
  }
  return ordered;
}

/**
 * Indexes ANY SillyTavern `.json` (`entries` dict or array, or `character_book`) or
 * `.md`/`.txt` worldbook in `< 80ms` for 300–1,000+ entries using 100% generic
 * structural & semantic parsing.
 */
export function indexWorldbookText(
  rawText: string,
  sourceName = 'worldbook',
): WorldbookGeoIndex {
  const startedAt = nowMs();
  const cleaned = typeof rawText === 'string' ? rawText.replace(/^\uFEFF/, '').trim() : '';

  const buckets: Record<WorldbookCategoryBucket, WorldbookIndexedEntry[]> = {
    terrain: [],
    polities: [],
    cities: [],
    landmarks: [],
    transport: [],
    other: [],
  };

  if (!cleaned) {
    return {
      sourceName,
      sourceFormat: 'plain-text',
      totalRawEntries: 0,
      filteredOutCount: 0,
      entryCount: 0,
      entries: [],
      buckets,
      bucketCounts: {
        terrain: 0,
        polities: 0,
        cities: 0,
        landmarks: 0,
        transport: 0,
        other: 0,
      },
      anchors: [],
      routes: [],
      macroRelief: { matchedCues: [] },
      speedHints: [],
      knownPlaces: [],
      minorSettlementNames: [],
      parseMs: Math.max(0, round2(nowMs() - startedAt)),
    };
  }

  let sourceFormat: WorldbookGeoIndex['sourceFormat'] = 'plain-text';
  let rawEntries: RawWorldbookEntry[] = [];

  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      if (Array.isArray(parsed)) {
        sourceFormat = 'json-array';
        rawEntries = parsed
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
          .map((obj, idx) => toRawEntryFromObject(obj, idx));
      } else if (parsed && typeof parsed === 'object') {
        const root = parsed as Record<string, unknown>;
        const stList = extractSillyTavernRawEntries(root);
        if (stList !== null) {
          sourceFormat = 'sillytavern-json';
          rawEntries = stList
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
            .map((obj, idx) => toRawEntryFromObject(obj, idx));
        }
      }
    } catch {
      // Fall through to markdown/plain-text parser
    }
  }

  if (rawEntries.length === 0 && sourceFormat === 'plain-text') {
    const split = splitMarkdownOrPlainTextEntries(cleaned);
    sourceFormat = split.format;
    rawEntries = split.entries;
  }

  const totalRawEntries = rawEntries.length;
  let filteredOutCount = 0;
  const entries: WorldbookIndexedEntry[] = [];

  for (const raw of rawEntries) {
    if (raw.disabled) {
      filteredOutCount += 1;
      continue;
    }
    if (!raw.title.trim() && !raw.content.trim()) {
      filteredOutCount += 1;
      continue;
    }
    if (isSystemOrNoiseEntry(raw.title, raw.content)) {
      filteredOutCount += 1;
      continue;
    }

    const { prefixTag, cleanTitle } = stripTitlePrefix(raw.title);
    const bucket = classifyEntryBucket(raw.title, prefixTag, raw.keys, raw.content);
    const parentName = inferParentFromTitle(cleanTitle);

    const indexed: WorldbookIndexedEntry = {
      uid: raw.uid,
      order: raw.order,
      title: raw.title,
      cleanTitle,
      keys: raw.keys,
      secondaryKeys: raw.secondaryKeys,
      content: raw.content,
      bucket,
      ...(parentName ? { parentName } : {}),
    };

    entries.push(indexed);
    buckets[bucket].push(indexed);
  }

  // Zero-cost structured extraction across indexed entries
  const scaleAcc: WorldbookCanvasScaleInfo = {};
  const rawAnchors: WorldbookNormalizedAnchor[] = [];
  const rawRoutes: WorldbookExtractedRoute[] = [];
  const speedHints: WorldbookSpeedHint[] = [];
  const macroRelief: WorldbookMacroReliefCue = { matchedCues: [] };
  const seenReliefCues = new Set<string>();

  for (const entry of entries) {
    extractScaleFromText(entry.content, scaleAcc);
    extractAnchorsFromEntry(entry, rawAnchors);

    if (entry.bucket === 'terrain' || entry.bucket === 'other') {
      extractMacroReliefFromText(entry.content, macroRelief, seenReliefCues);
    }
    if (
      entry.bucket === 'transport' ||
      entry.content.includes('↔') ||
      entry.content.includes('→') ||
      entry.content.includes('->')
    ) {
      extractRoutesAndSpeedHints(entry, rawRoutes, speedHints);
    }
  }

  const canvasScale = finalizeScaleInfo(scaleAcc);
  const anchors = deduplicateAnchors(rawAnchors);
  const routes = deduplicateRoutes(rawRoutes);

  // Deduplicated known places (prioritizing anchors, routes, polities, cities, landmarks)
  const knownPlaces: string[] = [];
  const seenPlaceKeys = new Set<string>();
  const addKnownPlace = (raw: string) => {
    const clean = stripParentheticalTags(raw).trim();
    if (clean.length < 2 || clean.length > 26 || GENERIC_NON_PLACE_WORDS.has(clean)) return;
    const key = normalizeNameKey(clean);
    if (!key || seenPlaceKeys.has(key)) return;
    seenPlaceKeys.add(key);
    knownPlaces.push(clean);
  };

  for (const a of anchors) addKnownPlace(a.name);
  for (const r of routes) {
    addKnownPlace(r.fromName);
    addKnownPlace(r.toName);
  }
  for (const e of [...buckets.polities, ...buckets.cities, ...buckets.terrain]) {
    if (!e.parentName) {
      addKnownPlace(e.cleanTitle);
    }
    if (knownPlaces.length >= 240) break;
  }

  // Minor settlements pool for `populateEraRuralSettlements({ preferredNames })`
  const minorSettlementNames: string[] = [];
  const seenMinorKeys = new Set<string>();
  const addMinorName = (raw: string) => {
    const clean = stripParentheticalTags(raw).trim();
    if (clean.length < 2 || clean.length > 18 || GENERIC_NON_PLACE_WORDS.has(clean)) return;
    const key = normalizeNameKey(clean);
    if (!key || seenMinorKeys.has(key)) return;
    seenMinorKeys.add(key);
    minorSettlementNames.push(clean);
  };

  for (const a of anchors) {
    if (MINOR_SETTLEMENT_ANCHOR_KINDS.has(a.kind)) {
      addMinorName(a.name);
    }
  }
  for (const e of [...buckets.cities, ...buckets.landmarks]) {
    const title = stripParentheticalTags(e.cleanTitle);
    if (/(?:村|镇|堡|关|营|哨|驿|渡|寨|屯|遗址|遗迹)$/.test(title)) {
      addMinorName(title);
    }
    if (minorSettlementNames.length >= 80) break;
  }

  const bucketCounts: Record<WorldbookCategoryBucket, number> = {
    terrain: buckets.terrain.length,
    polities: buckets.polities.length,
    cities: buckets.cities.length,
    landmarks: buckets.landmarks.length,
    transport: buckets.transport.length,
    other: buckets.other.length,
  };

  return {
    sourceName,
    sourceFormat,
    totalRawEntries,
    filteredOutCount,
    entryCount: entries.length,
    entries,
    buckets,
    bucketCounts,
    ...(canvasScale ? { canvasScale } : {}),
    anchors,
    routes,
    macroRelief,
    speedHints,
    knownPlaces,
    minorSettlementNames,
    parseMs: Math.max(0, round2(nowMs() - startedAt)),
  };
}
