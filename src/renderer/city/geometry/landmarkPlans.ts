/**
 * World Map Studio — City Street Layout — Articulated 16-Category RPG Composite Landmark Plans (Canvas + SVG Shared)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { RenderedCityLandmark, ThemeTokens, Vec2 } from '../../../schema';
import { safeColor, type LandmarkVisualStyle, type StreetLayoutPalette } from '../palette';
import { computePolygonCentroid, findLongestEdgeAngle } from '../sharedGeometry';
import { clampPointInsideRing, clampSegmentEndpointsInsideRing } from './ringMath';

interface ArticulatedLandmarkVolume {
  poly: Vec2[];
  tone: 'main' | 'wing' | 'dome';
  isPrimary?: boolean;
  isOctagon?: boolean;
  planTag?: string;
  ridgeAngle?: number;
  ribs?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkGarden {
  poly: Vec2[];
  kind: 'stone' | 'garden' | 'water';
  dashed?: boolean;
  planTag?: string;
  crossPaths?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkAwning {
  poly: Vec2[];
  stripePoly: Vec2[];
  fill: string;
}

interface ArticulatedLandmarkLine {
  a: Vec2;
  b: Vec2;
  weight: number;
  color: string;
  opacity?: number;
}

interface ArticulatedLandmarkCircle {
  pos: Vec2;
  r: number;
  fill: string;
  stroke: string;
  strokeWeight: number;
  ribs?: number;
  cross?: boolean;
  innerRingFill?: string;
}

interface ArticulatedLandmarkPlan {
  plinthPoly: Vec2[] | null;
  gardens: ArticulatedLandmarkGarden[];
  volumes: ArticulatedLandmarkVolume[];
  awnings: ArticulatedLandmarkAwning[];
  lines: ArticulatedLandmarkLine[];
  circles: ArticulatedLandmarkCircle[];
}

/**
 * Decomposes any landmark bounding footprint (`lm.footprint`) into an articulated,
 * multi-wing, 2.5D pitched-roof copperplate architectural plan (Latin-cross cathedral,
 * H-plan palace with parterre forecourt, 4-wing hollow cloister quadrangle for academy &
 * library, colonnaded market halls, octagonal alchemy rotunda, U-wing guildhall, fortified
 * keep, twin harbor warehouses, Greek-cross hospital, L-wing inn/smith, etc.) — ZERO
 * monolithic solid-bordered rectangular sticker boxes! Shared 1:1 between Canvas 2D & SVG.
 */
export function buildArticulatedLandmarkPlan(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): ArticulatedLandmarkPlan {
  const empty: ArticulatedLandmarkPlan = {
    plinthPoly: null,
    gardens: [],
    volumes: [],
    awnings: [],
    lines: [],
    circles: [],
  };
  if (lm.footprint.length < 3) return empty;

  const [rawCx, rawCy] = computePolygonCentroid(lm.footprint);
  const angle = findLongestEdgeAngle(lm.footprint);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Measure true rotated local extents and align center to the rotated envelope midpoint
  // so composite L/U/H/T/cross footprints align cleanly without centroid drift
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < lm.footprint.length; i += 1) {
    const dx = lm.footprint[i][0] - rawCx;
    const dy = lm.footprint[i][1] - rawCy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const midU = (minU + maxU) * 0.5;
  const midV = (minV + maxV) * 0.5;
  const cx = rawCx + midU * cosA - midV * sinA;
  const cy = rawCy + midU * sinA + midV * cosA;
  const halfL = Math.max(3.2, (maxU - minU) * 0.5);
  const halfS = Math.max(2.6, (maxV - minV) * 0.5);
  const minSpan = Math.min(halfL, halfS);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = safeColor(isDark ? colors.accent : palette.buildingStroke, '#5c4530');
  const yStroke = safeColor(palette.landmarkCourtyardStroke, '#7a6247');
  const domeStone = isDark ? '#5a5364' : '#ddd0b4';
  const lanternStone = isDark ? '#70687a' : '#ebe1ca';
  const crossAngle = angle + Math.PI * 0.5;

  const toW = (u: number, v: number): Vec2 => [
    cx + u * cosA - v * sinA,
    cy + u * sinA + v * cosA,
  ];
  const rect = (u0: number, v0: number, u1: number, v1: number): Vec2[] => [
    toW(u0 * halfL, v0 * halfS),
    toW(u1 * halfL, v0 * halfS),
    toW(u1 * halfL, v1 * halfS),
    toW(u0 * halfL, v1 * halfS),
  ];
  const regularPoly = (cu: number, cv: number, rx: number, ry: number, sides: number): Vec2[] => {
    const out: Vec2[] = [];
    for (let k = 0; k < sides; k += 1) {
      const th = (k / sides) * Math.PI * 2 + Math.PI / sides;
      out.push(toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry));
    }
    return out;
  };
  const radialRibs = (cu: number, cv: number, rx: number, ry: number, count: number): Array<[Vec2, Vec2]> => {
    const out: Array<[Vec2, Vec2]> = [];
    for (let k = 0; k < count; k += 1) {
      const th = (k / count) * Math.PI;
      out.push([
        toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry),
        toW(cu * halfL - Math.cos(th) * rx, cv * halfS - Math.sin(th) * ry),
      ]);
    }
    return out;
  };

  const gardens: ArticulatedLandmarkGarden[] = [];
  const volumes: ArticulatedLandmarkVolume[] = [];
  const awnings: ArticulatedLandmarkAwning[] = [];
  const lines: ArticulatedLandmarkLine[] = [];
  const circles: ArticulatedLandmarkCircle[] = [];
  let plinthPoly: Vec2[] | null = lm.footprint;

  switch (lm.category) {
    case 'palace': {
      // H-plan grand palace: recessed north parterre forecourt, central hipped audience hall
      // with ribbed cupola, twin projecting east/west pavilions, front colonnade & ceremonial stairs!
      gardens.push({
        poly: rect(-0.92, -0.96, 0.92, -0.24),
        kind: 'stone',
        planTag: 'palace-forecourt',
      });
      gardens.push({
        poly: rect(-0.54, -0.88, -0.14, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(-0.34 * halfL, -0.88 * halfS), toW(-0.34 * halfL, -0.36 * halfS)],
          [toW(-0.54 * halfL, -0.62 * halfS), toW(-0.14 * halfL, -0.62 * halfS)],
        ],
      });
      gardens.push({
        poly: rect(0.14, -0.88, 0.54, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(0.34 * halfL, -0.88 * halfS), toW(0.34 * halfL, -0.36 * halfS)],
          [toW(0.14 * halfL, -0.62 * halfS), toW(0.54 * halfL, -0.62 * halfS)],
        ],
      });
      // Twin projecting east & west wing pavilions
      volumes.push(
        { poly: rect(-0.98, -0.84, -0.62, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.62, -0.84, 0.98, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        // Grand central royal audience hall
        { poly: rect(-0.64, -0.22, 0.64, 0.66), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      // Central forecourt fountain basin + ribbed imperial cupola lantern
      circles.push({
        pos: toW(0, -0.62 * halfS),
        r: Math.max(1.1, minSpan * 0.14),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.65,
      });
      circles.push({
        pos: toW(0, 0.22 * halfS),
        r: Math.max(2.0, minSpan * 0.34),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.85,
        ribs: 4,
        innerRingFill: lanternStone,
      });
      // Ceremonial south entrance stair steps & colonnade column capitals
      for (let st = 0; st < 3; st += 1) {
        const sv = 0.74 + st * 0.085;
        lines.push({
          a: toW(-0.38 * halfL, sv * halfS),
          b: toW(0.38 * halfL, sv * halfS),
          weight: 0.52,
          color: bStroke,
        });
      }
      for (let col = -3; col <= 3; col += 1) {
        circles.push({
          pos: toW(col * 0.14 * halfL, 0.68 * halfS),
          r: Math.max(0.34, minSpan * 0.05),
          fill: colors.wingRoof,
          stroke: bStroke,
          strokeWeight: 0.45,
        });
      }
      break;
    }

    case 'cathedral': {
      // Genuine sculpted Latin-cross cathedral: NO bounding rectangle box!
      plinthPoly = null;
      // Western paved parvis forecourt
      gardens.push({ poly: rect(-1.08, -0.66, -0.76, 0.66), kind: 'stone' });
      // Semicircular vaulted eastern apse
      const apseR = Math.max(1.6, halfS * 0.38);
      const apsePoly: Vec2[] = [];
      for (let k = 0; k <= 8; k += 1) {
        const th = -Math.PI * 0.5 + (k / 8) * Math.PI;
        apsePoly.push(toW(0.72 * halfL + Math.cos(th) * apseR, Math.sin(th) * apseR));
      }
      volumes.push(
        // Eastern choir apse
        { poly: apsePoly, tone: 'wing', ridgeAngle: angle },
        // Protruding N-S transept arms
        {
          poly: rect(-0.22, -0.98, 0.24, 0.98),
          tone: 'wing',
          planTag: 'cathedral-transept',
          ridgeAngle: crossAngle,
        },
        // Primary long E-W nave hall
        { poly: rect(-0.78, -0.38, 0.74, 0.38), tone: 'main', isPrimary: true, ridgeAngle: angle },
        // Twin western square bell towers
        { poly: rect(-0.92, -0.64, -0.62, -0.26), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.92, 0.26, -0.62, 0.64), tone: 'wing', ridgeAngle: angle },
      );
      // Flying buttress piers flanking the nave
      for (const bx of [-0.54, -0.36, 0.38, 0.56]) {
        lines.push(
          { a: toW(bx * halfL, -0.38 * halfS), b: toW(bx * halfL, -0.58 * halfS), weight: 0.75, color: bStroke },
          { a: toW(bx * halfL, 0.38 * halfS), b: toW(bx * halfL, 0.58 * halfS), weight: 0.75, color: bStroke },
        );
      }
      // Octagonal ribbed crossing lantern dome + engraved cross
      circles.push({
        pos: toW(0.01 * halfL, 0),
        r: Math.max(1.8, minSpan * 0.3),
        fill: isDark ? '#665f70' : '#d8c9a4',
        stroke: bStroke,
        strokeWeight: 0.95,
        cross: true,
      });
      break;
    }

    case 'academy':
    case 'library': {
      // True 4-wing hollow cloistered quadrangle wrapping an open central courtyard!
      const isAcademy = lm.category === 'academy';
      const wThickU = 0.28;
      const wThickV = 0.30;
      gardens.push({
        poly: rect(-1 + wThickU, -1 + wThickV, 1 - wThickU, 1 - wThickV),
        kind: isAcademy ? 'garden' : 'stone',
        planTag: 'quadrangle',
        crossPaths: [
          [toW((-1 + wThickU) * halfL, 0), toW((1 - wThickU) * halfL, 0)],
          [toW(0, (-1 + wThickV) * halfS), toW(0, (1 - wThickV) * halfS)],
        ],
      });
      // 4 distinct articulated pitched-roof cloister wings (N, S, W, E)
      volumes.push(
        { poly: rect(-0.98, -0.98, 0.98, -0.98 + wThickV), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.98, 0.98 - wThickV, 0.98, 0.98), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.98, -0.98 + wThickV * 0.85, -0.98 + wThickU, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.98 - wThickU, -0.98 + wThickV * 0.85, 0.98, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
      );
      if (isAcademy) {
        // Stepped octagonal astronomical observatory tower on NE wing corner
        const obsR = Math.max(1.7, minSpan * 0.27);
        volumes.push({
          poly: regularPoly(0.76, -0.72, obsR, obsR, 8),
          tone: 'dome',
          isOctagon: true,
          ribs: radialRibs(0.76, -0.72, obsR, obsR, 4),
        });
      } else {
        // Grand domed central reading rotunda set atop the north wing + entrance steps
        const rotR = Math.max(1.8, minSpan * 0.28);
        circles.push({
          pos: toW(0, (-0.98 + wThickV * 0.5) * halfS),
          r: rotR,
          fill: domeStone,
          stroke: bStroke,
          strokeWeight: 0.85,
          ribs: 4,
          innerRingFill: lanternStone,
        });
        // Small central courtyard fountain/sundial
        circles.push({
          pos: toW(0, 0),
          r: Math.max(0.9, minSpan * 0.11),
          fill: safeColor(palette.waterFill, '#8ea8b5'),
          stroke: yStroke,
          strokeWeight: 0.55,
        });
      }
      break;
    }

    case 'market': {
      // Open stone market plaza framed by L-shaped colonnaded market hall arcades + structured striped awnings!
      gardens.push({
        poly: rect(-0.96, -0.94, 0.96, 0.94),
        kind: 'stone',
        planTag: 'market-plaza',
      });
      // L-shaped covered colonnaded market hall wings along North & West edges
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.62), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.64, -0.66, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      );
      // Structured rows of restrained copperplate striped awning stalls
      const stripeColors = ['#c79a7c', '#cbb086', '#a8b39e', '#c29e82'];
      const cols = 3;
      const uStart = -0.50;
      const uSpan = 1.36 / cols;
      for (let row = 0; row < 2; row += 1) {
        const v0 = row === 0 ? -0.44 : 0.34;
        const v1 = row === 0 ? -0.10 : 0.68;
        for (let c = 0; c < cols; c += 1) {
          const su0 = uStart + c * uSpan;
          const su1 = su0 + uSpan * 0.80;
          const sc = stripeColors[(c + row) % stripeColors.length];
          awnings.push({
            poly: rect(su0, v0, su1, v1),
            stripePoly: rect(su0 + (su1 - su0) * 0.34, v0, su0 + (su1 - su0) * 0.66, v1),
            fill: sc,
          });
        }
      }
      // Central stone fountain basin
      circles.push({
        pos: toW(0.18 * halfL, 0.12 * halfS),
        r: Math.max(1.2, minSpan * 0.16),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.7,
      });
      break;
    }

    case 'alchemy_guild': {
      // Central octagonal observatory rotunda + twin pitched flanking laboratory wings wrapping open herb court!
      plinthPoly = null;
      gardens.push({ poly: rect(-0.88, -0.78, 0.88, 0.78), kind: 'garden' });
      const hexR = Math.max(2.2, minSpan * 0.46);
      volumes.push(
        { poly: rect(-0.96, -0.62, -0.42, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.62, 0.96, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        {
          poly: regularPoly(0, 0, hexR, hexR, 8),
          tone: 'main',
          isPrimary: true,
          planTag: 'alchemy-hex',
          isOctagon: true,
          ribs: radialRibs(0, 0, hexR, hexR, 4),
        },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(0.95, hexR * 0.36),
        fill: lanternStone,
        stroke: bStroke,
        strokeWeight: 0.65,
      });
      break;
    }

    case 'adventurer_guild': {
      // 3-wing U-shaped pitched timber-and-stone guildhall framing an open cobbled muster yard!
      gardens.push({
        poly: rect(-0.52, -0.22, 0.52, 0.94),
        kind: 'stone',
        planTag: 'guild-yard',
      });
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.24), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.26, -0.52, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.52, -0.26, 0.96, 0.90), tone: 'wing', ridgeAngle: crossAngle },
      );
      break;
    }

    case 'guardhouse': {
      // 4-wing fortified courtyard keep wrapping an open parade square + 4 round stone corner turrets!
      const wallT = 0.30;
      gardens.push({ poly: rect(-1 + wallT, -1 + wallT, 1 - wallT, 1 - wallT), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.94, -0.94, 0.94, -0.94 + wallT), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.94, 0.94 - wallT, 0.94, 0.94), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.94, -0.68, -0.94 + wallT, 0.68), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.94 - wallT, -0.68, 0.94, 0.68), tone: 'wing', ridgeAngle: crossAngle },
      );
      const tr = Math.max(1.3, minSpan * 0.24);
      for (const sx of [-0.88, 0.88] as const) {
        for (const sy of [-0.88, 0.88] as const) {
          circles.push({
            pos: toW(sx * halfL, sy * halfS),
            r: tr,
            fill: colors.wingRoof,
            stroke: safeColor(palette.towerStroke, bStroke),
            strokeWeight: 0.9,
            innerRingFill: domeStone,
          });
        }
      }
      break;
    }

    case 'smith': {
      // L-shaped pitched forge hall + recessed open anvil/coal yard + square chimney furnace tower!
      gardens.push({ poly: rect(-0.18, 0.04, 0.92, 0.92), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, 0.06), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.04, -0.18, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.78, 0.84, -0.22), tone: 'dome', ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0.63 * halfL, -0.50 * halfS),
        r: Math.max(1.0, minSpan * 0.16),
        fill: '#c8a07e',
        stroke: bStroke,
        strokeWeight: 0.75,
      });
      break;
    }

    case 'harbor': {
      // Twin parallel gabled stone waterfront warehouses separated by a cobbled cart alley + grounded quay crane!
      gardens.push({ poly: rect(-0.96, -0.18, 0.96, 0.18), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, -0.18), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.18, 0.72, 0.90), tone: 'wing', ridgeAngle: angle },
      );
      const plinthRadius = Math.max(0.85, Math.min(2.2, minSpan * 0.13));
      const baseInset = Math.max(0.35, plinthRadius * 0.85);
      const rawCraneBase = toW(0.76 * halfL, 0.54 * halfS);
      const craneBase = clampPointInsideRing(rawCraneBase, [cx, cy], lm.footprint, baseInset);
      const rawCraneTip = toW(0.94 * halfL, 0.86 * halfS);
      const clampedBoom = clampSegmentEndpointsInsideRing(
        craneBase,
        rawCraneTip,
        lm.footprint,
        baseInset,
        Math.max(0.18, minSpan * 0.04),
        0.35,
      );
      circles.push({
        pos: clampedBoom ? clampedBoom[0] : craneBase,
        r: plinthRadius,
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.72,
        innerRingFill: lanternStone,
      });
      if (clampedBoom) {
        lines.push({
          a: clampedBoom[0],
          b: clampedBoom[1],
          weight: 1.05,
          color: safeColor(palette.pierStroke, bStroke),
        });
      }
      break;
    }

    case 'hospital': {
      // Sculpted Greek-cross sanctuary pavilion set inside a serene muted-sage cloister garden!
      gardens.push({ poly: rect(-0.94, -0.94, 0.94, 0.94), kind: 'garden' });
      volumes.push(
        { poly: rect(-0.34, -0.92, 0.34, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.92, -0.34, 0.92, 0.34), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(1.3, minSpan * 0.22),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.75,
        cross: true,
      });
      break;
    }

    case 'station': {
      // Grand hipped front concourse headhouse + twin parallel vaulted train sheds with truss ribs!
      volumes.push(
        { poly: rect(-0.96, -0.90, -0.50, 0.90), tone: 'main', isPrimary: true, ridgeAngle: crossAngle },
        { poly: rect(-0.50, -0.82, 0.96, -0.06), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.50, 0.06, 0.96, 0.82), tone: 'wing', ridgeAngle: angle },
      );
      for (let t = -0.34; t <= 0.86; t += 0.24) {
        lines.push(
          { a: toW(t * halfL, -0.80 * halfS), b: toW(t * halfL, -0.08 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
          { a: toW(t * halfL, 0.08 * halfS), b: toW(t * halfL, 0.80 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
        );
      }
      break;
    }

    case 'black_market': {
      // Crooked staggered 3-wing warren surrounding a dashed-rim sunken covert court!
      gardens.push({
        poly: rect(-0.46, -0.36, 0.52, 0.44),
        kind: 'stone',
        dashed: true,
      });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.84, -0.36), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.38, -0.46, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.42, 0.44, 0.96, 0.92), tone: 'wing', ridgeAngle: angle },
      );
      break;
    }

    default: {
      // inn, tavern, custom: articulated L-wing / U-wing pitched inn & carriage courtyard!
      gardens.push({ poly: rect(-0.14, 0.04, 0.94, 0.92), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, 0.08), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.06, -0.14, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      );
      if (lm.category === 'inn' || lm.category === 'tavern') {
        circles.push({
          pos: toW(0.42 * halfL, 0.48 * halfS),
          r: Math.max(0.95, minSpan * 0.14),
          fill: '#cab07a',
          stroke: bStroke,
          strokeWeight: 0.65,
        });
      }
      break;
    }
  }

  return { plinthPoly, gardens, volumes, awnings, lines, circles };
}
