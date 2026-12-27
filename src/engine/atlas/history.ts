import { z } from 'zod';
import { MAX_DOCUMENT_JSON_BYTES, validateDocument, type AtlasManifest, type MapDocumentV1 } from '../../schema';
import {
  createUndoManager, extractActiveEditableState, type ActiveEditableState, type HistoryEdge,
  type HistorySnapshot, type LinkedAtlasStep, type UndoRedoManager,
} from '../timeline';

type Nodes = Record<string, MapDocumentV1>;
type Managers = Map<string, UndoRedoManager>;
const key = 'wms.undoHistory';
const directions = ['undo', 'redo'] as const;
const limit = 50;
const id = z.string().min(1);
const link = z.object({ child: id, parent: id, members: z.array(id).min(1).optional(), planId: id.optional() });
const fragment = z.union([z.string(), z.tuple([z.number().int().nonnegative(), z.number().int().positive()])]);
const edge = z.object({ link: z.number().int().nonnegative().optional(), delta: z.array(fragment), target: id,
  changes: z.array(z.tuple([id, z.array(fragment)])) });
const journal = z.object({
  atlas: id, root: id, links: z.array(link),
  sheets: z.array(z.object({
    node: id, parent: id.nullable(), current: id,
    undo: z.array(edge).max(limit), redo: z.array(edge).max(limit),
  })),
});
type Fragment = z.infer<typeof fragment>;
type Journal = z.infer<typeof journal>;
type Block = { text: string; hash: string };
const maxExpanded = 256 * 1024 * 1024;

// Detect a changed map or corrupted journal, independently of the ZIP container.
// This is an accidental-change check, not authentication of the archive.
function checksum(text: string) {
  let a = 2166136261, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const n = text.charCodeAt(i);
    a = Math.imul(a ^ n, 16777619);
    b = Math.imul(b ^ n, 0x85ebca6b);
  }
  return text.length + '-' + (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36);
}

function ordered<T extends { id: string }>(items?: T[]) {
  return items?.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function portableBackdrop(b: MapDocumentV1['view']['backdrop']) {
  return b && { ...b, previewUrl: b.previewUrl?.startsWith('blob:') ? undefined : b.previewUrl };
}

// The ZIP writer sorts entity lists. Object insertion order and browsing
// preferences must never change the base of an undo delta.
function sortedText(input: unknown) {
  return JSON.stringify(input, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const record: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(value).sort()) record[k] = value[k];
    return record;
  });
}

// One unchanged metropolitan layout can be 14 MiB. Keep it shared across
// ordinary edits just as the in-memory manager does. Cache only for this save.
function encodeState(state: ActiveEditableState, cache = new WeakMap<object, Block>()) {
  const blocks = new Map<string, Block>();
  for (const [name, value] of Object.entries(state.extensions)) {
    let block = cache.get(value);
    if (!block) {
      const text = sortedText(value);
      block = { text, hash: checksum(text) };
      cache.set(value, block);
    }
    blocks.set(name, block);
  }
  const layers = state.layers;
  const clean = {
    ...state,
    extensions: Object.fromEntries([...blocks].map(([k, b]) => [k, b.hash])),
    view: { eraPreset: state.view.eraPreset, backdrop: portableBackdrop(state.view.backdrop) },
    layers: { ...layers, regions: ordered(layers.regions), realms: ordered(layers.realms),
      provinces: ordered(layers.provinces), annotations: ordered(layers.annotations),
      settlements: ordered(layers.settlements), routes: ordered(layers.routes) },
    zLayers: state.zLayers?.map(l => ({ ...l, annotations: ordered(l.annotations),
      settlements: ordered(l.settlements), routes: ordered(l.routes), backdrop: portableBackdrop(l.backdrop) })),
    verticalPortals: ordered(state.verticalPortals),
    extensionsUsed: [...new Set(state.extensionsUsed)].sort(),
  };
  return { text: sortedText(clean), blocks };
}

// Reuse runs of unchanged JSON records even after an insertion shifts every
// subsequent building. References only point into the adjacent saved state.
// No paths, executable operations, timeline snapshots or asset blobs are stored.
function difference(from: string, to: string) {
  if (from === to) return [];
  const offsets = new Map<string, number>();
  for (let start = 0; start < from.length;) {
    const end = from.indexOf('}', start) + 1 || from.length;
    if (end - start >= 16) offsets.set(from.slice(start, end), start);
    start = end;
  }
  const parts: Fragment[] = [];
  let literal = 0, cursor = 0;
  for (let start = 0; start < to.length;) {
    const end = to.indexOf('}', start) + 1 || to.length;
    const chunk = to.slice(start, end);
    const match = from.startsWith(chunk, cursor) ? cursor : offsets.get(chunk);
    if (match !== undefined) {
      if (literal < start) parts.push(to.slice(literal, start));
      const prev = parts.at(-1);
      if (Array.isArray(prev) && match === cursor) prev[1] += chunk.length;
      else parts.push([match, chunk.length]);
      cursor = match + chunk.length;
      literal = end;
    }
    start = end;
  }
  if (literal < to.length) parts.push(to.slice(literal));
  return parts;
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('历史记录与当前工程不一致');
}

function expand(from: string, delta: Fragment[]) {
  if (!delta.length) return from;
  let size = 0;
  const pieces = delta.map(part => {
    if (typeof part !== 'string') check(part[0] + part[1] <= from.length);
    size += typeof part === 'string' ? part.length : part[1];
    check(size <= MAX_DOCUMENT_JSON_BYTES);
    return typeof part === 'string' ? part : from.slice(part[0], part[0] + part[1]);
  });
  return pieces.join('');
}

function members(s: LinkedAtlasStep) {
  return s.members ?? [s.child, s.parent];
}

// After history eviction or editing a branch following undo, one manager may
// no longer have a matching edge. Never revive the other half as a local edit.
function trimUnreachable(stacks: Map<string, HistorySnapshot>) {
  let changed: boolean;
  do {
    changed = false;
    for (const [node, stack] of stacks) for (const dir of directions) {
      const index = stack[dir].findIndex(({ link: s }) => s && (!members(s).includes(node) ||
        members(s).some(peer => !stacks.get(peer)?.[dir].some(e => e.link === s))));
      if (index >= 0) {
        stack[dir].length = index;
        changed = true;
      }
    }
  } while (changed);
}

export function withoutHistory(manifest: AtlasManifest) {
  if (!manifest.extensions?.[key]) return manifest;
  const extensions = { ...manifest.extensions };
  delete extensions[key];
  return { ...manifest, extensions };
}

export function hasHistory(manifest: AtlasManifest) {
  return !!manifest.extensions?.[key];
}

/** Only the storage copy of the manifest has a journal. Lightweight sharing,
 * individual maps and the running editor never inherit stale undo snapshots. */
export function saveHistory(manifest: AtlasManifest, nodes: Nodes, managers: Managers) {
  const clean = withoutHistory(manifest);
  const stacks = new Map<string, HistorySnapshot>();
  const bases = new Map<string, ReturnType<typeof encodeState>>();
  const cache = new WeakMap<object, Block>();
  for (const [node, m] of managers) {
    if (!nodes[node] || !manifest.nodes[node] || (!m.canUndo() && !m.canRedo())) continue;
    const current = encodeState(extractActiveEditableState(nodes[node]), cache);
    // An untracked edit must remain a barrier, not become the base of an old transition.
    if (current.text !== encodeState(extractActiveEditableState(m.getCurrent()), cache).text) continue;
    stacks.set(node, m.snapshot());
    bases.set(node, current);
  }
  trimUnreachable(stacks);
  const links: LinkedAtlasStep[] = [];
  const sheets: Journal['sheets'] = [];
  let budget = maxExpanded;
  for (const [node, stack] of stacks) {
    if (!stack.undo.length && !stack.redo.length) continue;
    const base = bases.get(node)!;
    const encode = (edges: HistoryEdge[]) => {
      let current = base;
      return edges.map(({ state, link: s }) => {
        const target = encodeState(state, cache);
        const changes: [string, Fragment[]][] = [];
        budget -= target.text.length;
        for (const [name, block] of target.blocks) {
          const previous = current.blocks.get(name)?.text ?? '';
          if (previous !== block.text) {
            budget -= block.text.length;
            changes.push([name, difference(previous, block.text)]);
          }
        }
        if (budget < 0) throw new Error('撤销记录展开后过大，未覆盖已保存的工程。');
        if (s && !links.includes(s)) links.push(s);
        const result = { target: checksum(target.text), delta: difference(current.text, target.text), changes,
          link: s ? links.indexOf(s) : undefined };
        current = target;
        return result;
      });
    };
    sheets.push({ node, parent: manifest.nodes[node].parentNodeId ?? null, current: checksum(base.text),
      undo: encode(stack.undo), redo: encode(stack.redo) });
  }
  if (!sheets.length) return clean;
  const payload = JSON.stringify({ atlas: manifest.atlasId, root: manifest.rootNodeId, links, sheets });
  const saved = { ...clean, extensions: { ...clean.extensions, [key]: { version: 1, payload, check: checksum(payload) } } };
  if (new TextEncoder().encode(JSON.stringify(saved)).length > MAX_DOCUMENT_JSON_BYTES)
    throw new Error('撤销记录超过工程清单的 20 MiB 上限，未覆盖已保存的工程。');
  return saved;
}

export type HistoryStatus = 'restored' | 'empty' | 'skipped';

export function openHistory(manifest: AtlasManifest, nodes: Nodes): { managers: Managers; status: HistoryStatus } {
  const create = (stacks?: Map<string, HistorySnapshot>) => new Map(Object.entries(nodes)
    .map(([node, doc]) => [node, createUndoManager(doc, limit, stacks?.get(node))] as const));
  const record = manifest.extensions?.[key];
  if (!record) return { managers: create(), status: 'empty' };
  try {
    const { payload } = record;
    check(record.version === 1 && typeof payload === 'string' && payload.length <= MAX_DOCUMENT_JSON_BYTES &&
      checksum(payload) === record.check);
    const data = journal.parse(JSON.parse(payload));
    check(data.atlas === manifest.atlasId && data.root === manifest.rootNodeId && data.sheets.length > 0);
    const stacks = new Map<string, HistorySnapshot>();
    const seen = new Map<LinkedAtlasStep, { direction: string; ids: Set<string> }>();
    let budget = maxExpanded;
    for (const sheet of data.sheets) {
      const { node, parent } = sheet;
      check(!stacks.has(node) && Object.hasOwn(nodes, node) && Object.hasOwn(manifest.nodes, node) &&
        (manifest.nodes[node].parentNodeId ?? null) === parent && sheet.undo.length + sheet.redo.length <= limit);
      const doc = nodes[node];
      const base = encodeState(extractActiveEditableState(doc));
      check(checksum(base.text) === sheet.current);
      const stack: HistorySnapshot = { undo: [], redo: [] };
      for (const dir of directions) {
        let current = base.text;
        const blocks = new Map(base.blocks);
        let extensions = doc.extensions;
        for (const edge of sheet[dir]) {
          const s = edge.link === undefined ? undefined : data.links[edge.link];
          if (edge.link !== undefined) {
            check(s && members(s).includes(node));
            const group = seen.get(s) ?? { direction: dir, ids: new Set<string>() };
            check(group.direction === dir && !group.ids.has(node));
            group.ids.add(node);
            seen.set(s, group);
          }
          current = expand(current, edge.delta);
          budget -= current.length;
          check(budget >= 0 && checksum(current) === edge.target);
          const raw = JSON.parse(current);
          check(raw.meta?.id === doc.meta.id && typeof raw.activeSnapshotId === 'string');
          const hashes = z.record(z.string(), id).parse(raw.extensions);
          const changed: MapDocumentV1['extensions'] = Object.create(null);
          for (const [name, delta] of edge.changes) {
            check(Object.hasOwn(hashes, name) && !Object.hasOwn(changed, name));
            const text = expand(blocks.get(name)?.text ?? '', delta);
            budget -= text.length;
            check(budget >= 0 && checksum(text) === hashes[name]);
            blocks.set(name, { text, hash: hashes[name] });
            changed[name] = JSON.parse(text);
          }
          const shared: MapDocumentV1['extensions'] = {};
          for (const name of blocks.keys()) {
            if (!Object.hasOwn(hashes, name)) blocks.delete(name);
            else if (!Object.hasOwn(changed, name)) shared[name] = extensions[name];
          }
          for (const [name, hash] of Object.entries(hashes)) check(blocks.get(name)?.hash === hash);
          const checked = validateDocument({ ...raw, extensions: changed, view: { ...doc.view, ...raw.view,
            backdrop: raw.view.backdrop },
            assets: doc.assets, timeline: { ...doc.timeline, activeSnapshotId: raw.activeSnapshotId } });
          check(checked.ok);
          extensions = { ...shared, ...checked.document.extensions };
          checked.document.extensions = extensions;
          stack[dir].push({ state: extractActiveEditableState(checked.document), link: s });
        }
      }
      stacks.set(node, stack);
    }
    for (const s of data.links) {
      const group = seen.get(s);
      const ids = members(s);
      check(group && ids.includes(s.child) && ids.includes(s.parent) && ids.length === group.ids.size &&
        new Set(ids).size === ids.length && ids.every(k => group.ids.has(k)));
    }
    return { managers: create(stacks), status: 'restored' };
  } catch {
    // A historical payload is optional. Never discard current maps or apply
    // the valid-looking subset of a damaged cross-map operation.
    return { managers: create(), status: 'skipped' };
  }
}
