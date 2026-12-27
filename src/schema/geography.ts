import { z } from 'zod';

export const anchorKinds = [
  'continent', 'polity', 'province', 'capital', 'city', 'town', 'village', 'fortress',
  'port', 'airport', 'ruin', 'landmark', 'mountain', 'plateau', 'hill', 'forest', 'taiga',
  'tropical_forest', 'desert', 'wetland', 'tundra', 'snow', 'farmland', 'plains', 'basin',
  'sea', 'lake', 'river', 'island', 'peninsula', 'other',
] as const;
export type AnchorKind = typeof anchorKinds[number];

const label = z.string().trim().min(1).max(120);
const dimension = z.number().finite().positive().max(1e9);
const unit = z.number().finite().min(0).max(1);
const waterfront = z.enum(['none', 'sea', 'estuary', 'river', 'canal', 'lake', 'lake-river', 'lake-island']);
export type Waterfront = z.infer<typeof waterfront>;
const common = {
  name: label, kind: z.enum(anchorKinds).optional(), realm: label.optional(),
  waterfront: waterfront.optional(), parentName: label.optional(), summary: z.string().max(500).optional(),
};
const point = z.union([
  z.object({ ...common, nx: unit, ny: unit }).strict(),
  z.object({ ...common, x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() }).strict(),
]);

/** Top-left origin. Explicit dimensions remove any ambiguity between pixels and fractions. */
export const geographySchema = z.object({
  width: dimension.optional(), height: dimension.optional(), spanWidthKm: dimension.optional(),
  anchors: z.array(point).min(1).max(1000),
}).strict().superRefine(({width, height, anchors}, ctx) => {
  const problem = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  if (Boolean(width) !== Boolean(height)) problem('请同时提供画布宽高');
  if (width && height && Math.max(width / height, height / width) > 8) problem('画布长宽比不得超过 8 倍');
  const names = new Set<string>();
  for (const a of anchors) {
    if ('x' in a && (!width || !height || a.x > width || a.y > height)) {
      problem(a.name + ' 的坐标超出画布或缺少宽高');
    }
    if (names.has(a.name)) problem('坐标名称重复，请为同名地点增加地区后缀 · ' + a.name);
    names.add(a.name);
  }
});

export type CoordinateGeography = z.infer<typeof geographySchema>;
