import { describe, expect, it } from 'vitest';
import { createEmptyDocument, type MapDocumentV1 } from '../../src/schema';
import { createAtlasManifest } from '../../src/engine/atlasTree';
import { openHistory, saveHistory, withoutHistory } from '../../src/engine/atlas/history';
import { historyPeers } from '../../src/engine/timeline';

function twoSheets() {
  const doc = createEmptyDocument({ id: 'world', title: '世界' });
  const manifest = createAtlasManifest(doc, { rootNodeId: 'root' });
  manifest.nodes.city = { ...manifest.nodes.root, nodeId: 'city', parentNodeId: 'root', scaleKind: 'settlement' };
  const nodes: Record<string, MapDocumentV1> = { root: doc, city: createEmptyDocument({ id: 'city', title: '城' }) };
  const managers = openHistory(manifest, nodes).managers;
  function edit(node: string, title: string, step?: { child: string; parent: string; planId: string }) {
    const d = nodes[node];
    nodes[node] = { ...d, meta: { ...d.meta, title } };
    managers.get(node)!.push(nodes[node], step);
  }
  function batch(title: string) {
    const step = { child: 'city', parent: 'root', planId: 'same-id' };
    edit('root', title, step);
    edit('city', title, step);
  }
  return { manifest, nodes, managers, edit, batch };
}

describe('portable atlas history', () => {
  it('does not invent history for an older archive, even with a recorded site', () => {
    const { manifest, nodes } = twoSheets();
    nodes.city.extensions['wms.cityPlans'] = { plans: [{ id: 'old' }] };
    const old = openHistory(manifest, nodes);
    expect(old.status).toBe('empty');
    expect(old.managers.get('city')!.canUndo()).toBe(false);
    expect(saveHistory(manifest, nodes, old.managers)).toBe(manifest);
  });

  it('keeps transaction identities separate, survives multiple saves and preserves user view preferences', () => {
    const { manifest, nodes, managers, batch } = twoSheets();
    batch('第一笔');
    batch('第二笔');
    const saved = saveHistory(manifest, nodes, managers);
    nodes.city.view.viewport.zoom = 3;
    const m = openHistory(structuredClone(saved), nodes).managers;
    const second = m.get('root')!.linkedStep('undo')!;
    expect(second).toBe(m.get('city')!.linkedStep('undo'));
    for (const [k, manager] of m) nodes[k] = manager.undo()!;
    expect(nodes.city.view.viewport.zoom).toBe(3);
    const again = openHistory(saveHistory(saved, nodes, m), nodes).managers;
    const first = again.get('root')!.linkedStep('undo')!;
    const redo = again.get('city')!.linkedStep('redo')!;
    expect(first).not.toBe(redo);
    expect(historyPeers(first, 'city', 'undo', again, nodes)).toEqual(['root']);
    expect(historyPeers(redo, 'root', 'redo', again, nodes)).toEqual(['city']);
    expect(again.get('city')!.undo()!.meta.title).toBe('城');
  });

  it('skips the whole journal on a changed sheet, missing peer, damaged record or foreign atlas', () => {
    const { nodes, manifest, managers, batch } = twoSheets();
    batch('批次');
    const saved = saveHistory(manifest, nodes, managers);
    const broken = structuredClone(saved);
    broken.extensions!['wms.undoHistory'].payload = 'invalid';
    const changed = structuredClone(nodes);
    changed.city.meta.title = '后来手动修改';
    const before = JSON.stringify(changed);
    for (const state of [openHistory(saved, changed), openHistory(saved, {root:nodes.root}),
      openHistory(broken, nodes), openHistory({...saved,atlasId:'other'},nodes)]) {
      expect(state.status).toBe('skipped');
      expect(state.managers.get('root')!.canUndo()).toBe(false);
    }
    expect(JSON.stringify(changed)).toBe(before);
    expect(withoutHistory(saved).extensions).not.toHaveProperty(['wms.undoHistory']);
  });

  it('does not revive an abandoned shared redo after a new edit, but preserves preceding undos', () => {
    const { nodes, manifest, managers, edit, batch } = twoSheets();
    edit('root', '先前地名');
    batch('规划');
    for (const [k, manager] of managers) nodes[k] = manager.undo()!;
    edit('city', '新改动');
    const { managers: m } = openHistory(saveHistory(manifest, nodes, managers), nodes);
    expect(m.get('root')!.canRedo()).toBe(false);
    expect(m.get('city')!.getCurrent().meta.title).toBe('新改动');
    expect(m.get('city')!.undo()!.meta.title).toBe('城');
    expect(m.get('root')!.undo()!.meta.title).toBe('世界');
  });

  it('trims an evicted link on its peers, without losing 50 later local steps or duplicating surveys', () => {
    const { nodes, manifest, managers, edit, batch } = twoSheets();
    nodes.city.extensions['sample.survey'] = { mesh: '地块'.repeat(100000) };
    batch('规划');
    for (let i=1;i<=55;i++) edit('city', '地名'+i);
    const saved = saveHistory(manifest, nodes, managers);
    expect(JSON.stringify(saved).length).toBeLessThan(60000);
    const { managers: m } = openHistory(saved, nodes);
    expect(m.get('root')!.canUndo()).toBe(false);
    const city = m.get('city')!;
    expect(city.getHistorySize().past).toBe(50);
    for (let i=54;i>=5;i--) {
      const d = city.undo()!;
      expect(d.meta.title).toBe('地名'+i);
      expect(d.extensions['sample.survey']).toBe(nodes.city.extensions['sample.survey']);
    }
    expect(city.canUndo()).toBe(false);
  });

  it('never promotes an untracked current change into a linked reversal', () => {
    const { nodes, manifest, managers, batch } = twoSheets();
    batch('规划');
    nodes.root.meta.title = '未入栈的修改';
    const reopened = openHistory(saveHistory(manifest,nodes,managers),nodes);
    expect(reopened.managers.get('city')!.canUndo()).toBe(false);
    expect(reopened.managers.get('root')!.getCurrent().meta.title).toBe('未入栈的修改');
  });
});
