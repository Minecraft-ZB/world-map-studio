/**
 * World Map Studio — WorldLoom / SillyTavern Bidirectional Bridge Barrel (`src/bridge/index.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / browser dependencies.
 * Re-exports the bidirectional bridge contract, blind-play anti-spoiler guard,
 * 4-layer temporal evaluator, zero-cost local geographic briefing generator,
 * and lossless `MapDocumentV1` <-> `BaseMapDocument` / `WorldMapSnapshotAtTick` converter.
 */

export * from './map-bridge-contract';
export * from './spoilers';
export * from './evaluator';
export * from './briefing';
export * from './converter';
