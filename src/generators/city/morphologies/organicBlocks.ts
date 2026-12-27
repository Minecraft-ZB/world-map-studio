/**
 * World Map Studio — Organic Medieval Blocks & Garden Lungs
 * (`src/generators/city/morphologies/organicBlocks.ts`)
 *
 * Wave 7 morphology hook inspired by 1572 Tudor London walled kitchen gardens
 * and 1739 Moscow manor private enclosures:
 * 1. Replaces bare beige interior voids with semantic fills:
 *    - `kitchen_garden` for garden/park/noble manor blocks (non-farm)
 *    - `lightwell` for dense `royal_civic` / `commercial_bustling` interior blocks
 * 2. Promotes 1–2 mid-ring existing park blocks (or at most 1 non-residential
 *    medium block adjacent to a non-palace landmark when no park exists) into
 *    a deliberate monastery/castle garden breathing lung (`intentionalMacroVoid`).
 * 3. Leaves `suburbZones` farm/pasture polygons untouched.
 */

import { dist, pointInPolygon, polygonCentroid } from '../../../engine/geometry';
import type {
  CityLandmarkCategory,
  RenderedCityLandmark,
  StreetBlockZone,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import type { MorphologyHookContext } from './types';

const MAX_EXISTING_PARK_LUNGS = 2;
const MID_RING_TARGET_RATIO = 0.5;
const MID_RING_MIN_RATIO = 0.2;
const MID_RING_MAX_RATIO = 0.82;
const MAX_NON_PARK_AREA_SHARE = 0.08;
const MAX_PLAZA_AREA_SHARE = 0.12;

const CLOISTER_AFFINITY_CATEGORIES: ReadonlySet<CityLandmarkCategory> = new Set([
  'cathedral',
  'academy',
  'library',
  'hospital',
  'alchemy_guild',
]);

interface BlockMetrics {
  readonly block: StreetBlockZone;
  readonly centroid: Vec2;
  readonly area: number;
  readonly radialRatio: number;
  readonly nearestNonPalaceDist: number;
  readonly hasCloisterAffinity: boolean;
  readonly overlapsPalace: boolean;
}

function polygonArea(poly: readonly Vec2[]): number {
  const n = poly.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) * 0.5;
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length * 0.5);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function isBlockNearPalace(
  blockPoly: readonly Vec2[],
  centroid: Vec2,
  palaces: readonly RenderedCityLandmark[],
  clearance: number,
): boolean {
  for (let i = 0; i < palaces.length; i += 1) {
    const lm = palaces[i];
    if (pointInPolygon(lm.position, blockPoly)) return true;
    if (lm.footprint.length >= 3 && pointInPolygon(centroid, lm.footprint)) return true;
    if (dist(centroid, lm.position) < clearance) return true;
  }
  return false;
}

function findNearestNonPalaceInfo(
  centroid: Vec2,
  landmarks: readonly RenderedCityLandmark[],
): { distance: number; cloisterAffinity: boolean } {
  let bestDist = Infinity;
  let bestCloister = false;
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    const d = dist(centroid, lm.position);
    const isCloister = CLOISTER_AFFINITY_CATEGORIES.has(lm.category);
    const effective = isCloister ? d * 0.85 : d;
    const bestEffective = bestCloister ? bestDist * 0.85 : bestDist;
    if (effective < bestEffective) {
      bestDist = d;
      bestCloister = isCloister;
    }
  }
  return { distance: bestDist, cloisterAffinity: bestCloister };
}

function hasUsableCourtyard(blk: StreetBlockZone): boolean {
  return Boolean(blk.courtyard && blk.courtyard.length >= 3);
}

function scoreParkLungCandidate(
  m: BlockMetrics,
  effRadius: number,
  medianArea: number,
): number {
  const inMidRing = m.radialRatio >= MID_RING_MIN_RATIO && m.radialRatio <= MID_RING_MAX_RATIO;
  const ringPenalty = Math.abs(m.radialRatio - MID_RING_TARGET_RATIO) + (inMidRing ? 0 : 0.45);
  const landmarkScore = Number.isFinite(m.nearestNonPalaceDist)
    ? Math.min(1.5, m.nearestNonPalaceDist / effRadius)
    : 1.25;
  const sizeRatio = medianArea > 0 ? m.area / medianArea : 1;
  const sizePenalty = sizeRatio < 0.25 ? 0.8 : sizeRatio > 3.2 ? 0.6 : Math.abs(Math.log(Math.max(0.25, sizeRatio))) * 0.25;
  const cloisterBonus = m.hasCloisterAffinity ? -0.22 : 0;
  const palacePenalty = m.overlapsPalace ? 2.0 : 0;
  return ringPenalty * 1.1 + landmarkScore * 0.55 + sizePenalty + cloisterBonus + palacePenalty;
}

function selectMonasteryGardenLungs(
  metrics: readonly BlockMetrics[],
  effRadius: number,
): Set<string> {
  const selected = new Set<string>();
  if (metrics.length === 0) return selected;

  const nonFarmAreas = metrics
    .filter((m) => m.block.kind !== 'farm' && m.area > 0)
    .map((m) => m.area);
  const totalUrbanArea = nonFarmAreas.reduce((acc, v) => acc + v, 0);
  const medianArea = computeMedian(nonFarmAreas);

  // Priority 1: Upgrade 1–2 existing park blocks (zero residential coverage loss).
  const parkCandidates = metrics
    .filter((m) => m.block.kind === 'park' && m.area > 0 && !m.overlapsPalace)
    .sort((a, b) => {
      const diff =
        scoreParkLungCandidate(a, effRadius, medianArea) -
        scoreParkLungCandidate(b, effRadius, medianArea);
      if (Math.abs(diff) > 1e-6) return diff;
      return a.block.id.localeCompare(b.block.id);
    });

  for (let i = 0; i < parkCandidates.length && selected.size < MAX_EXISTING_PARK_LUNGS; i += 1) {
    selected.add(parkCandidates[i].block.id);
  }
  if (selected.size > 0) return selected;

  // Priority 2: If no existing park exists, promote at most 1 medium non-residential
  // block adjacent to a non-palace landmark (preferring plazas to protect urban density).
  const maxLandmarkDist = effRadius * 0.45;
  const fallbackCandidates = metrics
    .filter((m) => {
      const b = m.block;
      if (b.kind === 'farm' || b.kind === 'dock' || b.kind === 'residential') return false;
      if (b.zoneArchetype === 'slum_tenement') return false;
      if (m.overlapsPalace || m.area <= 0) return false;
      if (!Number.isFinite(m.nearestNonPalaceDist) || m.nearestNonPalaceDist > maxLandmarkDist) {
        return false;
      }
      const maxShare = b.kind === 'plaza' ? MAX_PLAZA_AREA_SHARE : MAX_NON_PARK_AREA_SHARE;
      if (totalUrbanArea > 0 && m.area > totalUrbanArea * maxShare) return false;
      if (b.kind !== 'plaza' && medianArea > 0) {
        if (m.area < medianArea * 0.35 || m.area > medianArea * 2.4) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aIsPlaza = a.block.kind === 'plaza' ? 0 : 1;
      const bIsPlaza = b.block.kind === 'plaza' ? 0 : 1;
      if (aIsPlaza !== bIsPlaza) return aIsPlaza - bIsPlaza;
      const diff =
        scoreParkLungCandidate(a, effRadius, medianArea) -
        scoreParkLungCandidate(b, effRadius, medianArea);
      if (Math.abs(diff) > 1e-6) return diff;
      return a.block.id.localeCompare(b.block.id);
    });

  if (fallbackCandidates.length > 0) {
    selected.add(fallbackCandidates[0].block.id);
  }
  return selected;
}

export function applyOrganicBlocks(ctx: MorphologyHookContext): void {
  const blocks = ctx.blocks;
  if (!blocks || blocks.length === 0) return;

  const effRadius = Math.max(1, (Math.max(1, ctx.rx) + Math.max(1, ctx.ry)) * 0.5);
  const palaceClearance = Math.max(6, 18 / Math.max(0.25, ctx.metersPerUnit));

  const palaces: RenderedCityLandmark[] = [];
  const nonPalaces: RenderedCityLandmark[] = [];
  for (let i = 0; i < ctx.landmarks.length; i += 1) {
    const lm = ctx.landmarks[i];
    if (lm.category === 'palace') {
      palaces.push(lm);
    } else {
      nonPalaces.push(lm);
    }
  }

  const metrics: BlockMetrics[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (!blk.polygon || blk.polygon.length < 3) continue;
    const centroid = polygonCentroid(blk.polygon);
    const area = polygonArea(blk.polygon);
    const radialRatio = dist(centroid, ctx.center) / effRadius;
    const lmInfo = findNearestNonPalaceInfo(centroid, nonPalaces);
    const overlapsPalace = isBlockNearPalace(blk.polygon, centroid, palaces, palaceClearance);
    metrics.push({
      block: blk,
      centroid,
      area,
      radialRatio,
      nearestNonPalaceDist: lmInfo.distance,
      hasCloisterAffinity: lmInfo.cloisterAffinity,
      overlapsPalace,
    });
  }

  const lungIds = selectMonasteryGardenLungs(metrics, effRadius);

  // Promote monastery/castle garden breathing lungs first.
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.kind === 'farm') continue;

    if (lungIds.has(blk.id)) {
      blk.kind = 'park';
      blk.voidSemantic = 'kitchen_garden';
      blk.intentionalMacroVoid = true;
      blk.hasCourtyardGarden = true;
      blk.courtyard = undefined;
      blk.buildings = [];
      continue;
    }

    // Eliminate bare beige courtyards: Tudor walled kitchen gardens vs. dark slate lightwells.
    if (
      blk.hasCourtyardGarden === true ||
      blk.kind === 'park' ||
      blk.zoneArchetype === 'noble_wealthy'
    ) {
      blk.voidSemantic = 'kitchen_garden';
    } else if (
      !blk.intentionalMacroVoid &&
      (blk.zoneArchetype === 'royal_civic' || blk.zoneArchetype === 'commercial_bustling') &&
      blk.kind !== 'dock' &&
      (blk.kind !== 'plaza' || hasUsableCourtyard(blk))
    ) {
      blk.voidSemantic = 'lightwell';
    } else if (
      !blk.intentionalMacroVoid &&
      !blk.voidSemantic &&
      (blk.kind === 'core' || blk.kind === 'commercial') &&
      hasUsableCourtyard(blk)
    ) {
      blk.voidSemantic = 'lightwell';
    } else if (
      !blk.intentionalMacroVoid &&
      !blk.voidSemantic &&
      hasUsableCourtyard(blk)
    ) {
      blk.voidSemantic =
        blk.kind === 'dock' ||
        blk.kind === 'workshop' ||
        blk.zoneArchetype === 'workshop_harbor' ||
        blk.zoneArchetype === 'slum_tenement'
          ? 'lightwell'
          : 'kitchen_garden';
    }
  }

  // Note: `ctx.suburbZones` is intentionally left untouched so outer farms/pastures remain pristine.
}
