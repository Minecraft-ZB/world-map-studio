import { z } from 'zod';
import type { Vec2 } from './types';

// All coordinates use the receiving sheet, all dimensions use physical metres.
// Named references are scoped to one request. Never use a supplied id as an object key.
const id = z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N}_.-]+$/u);
const name = z.string().trim().min(1).max(80);
const value = z.number().finite();
const xy = z.tuple([value, value]);
const length = value.min(2).max(5000);
export const runwayCountSchema = z.number().int().min(1).max(4);
const common = { id, name, layerId: id.optional() };
const point = z.object({
  ...common,
  kind: z.enum(['station','airport','hospital','academy','market','library','landmark']),
  position: xy,
  partId: id.optional(),
  elevationMeters: value.optional(),
  sizeMeters: z.tuple([length, length]),
  runways: runwayCountSchema.optional(),
  bearing: value.min(-360).max(360).optional(),
  entrance: z.enum(['front','back']).optional(),
  policy: z.enum(['strict','near','auto']).optional(),
  radiusMeters: value.positive().max(5000).optional(),
}).strict().refine(p => p.policy !== 'near' || !!p.radiusMeters, '小范围选址必须指定 radiusMeters')
  .refine(p=>p.kind==='airport'||p.runways===undefined,'只有机场可以指定跑道数');
const line = z.object({
  ...common,
  kind: z.enum(['railway','road','river','metro']),
  via: z.array(z.union([xy, id])).min(2).max(80),
  widthMeters: value.min(1).max(500).optional(),
  routing: z.enum(['fixed','auto']).optional(),
  bridge: z.boolean().optional(),
}).strict();
const zone = z.object({
  ...common, kind: z.enum(['residential','commercial','industrial','park','plaza','reserve']),
  polygon: z.array(xy).min(3).max(32),
  density: value.min(.2).max(1).optional(),
}).strict();
const link = z.object({
  id, name, fromLayerId: id, toLayerId: id, position: xy,
  kind: z.enum(['stairs','elevator','portal']),
}).strict();

export const cityPlanSchema = z.object({
  id, points: z.array(point).max(48).optional(), lines: z.array(line).max(32).optional(),
  zones: z.array(zone).max(48).optional(), links: z.array(link).max(16).optional(),
}).strict().superRefine((p,ctx)=>{
  const all = [...p.points??[],...p.lines??[],...p.zones??[],...p.links??[]];
  if (!all.length || new Set(all.map(a=>a.id)).size !== all.length)
    ctx.addIssue({code:'custom',message:'规划不能为空，点、线、面和连接的编号必须互不重复'});
  const count = p.lines?.reduce((n,l)=>n+l.via.length,0)??0;
  if (count>320) ctx.addIssue({code:'custom',message:'单批线路控制点不能超过 320 个'});
});
export const planCommandSchema = z.object({
  mapId: z.string().min(1).max(256), plan:cityPlanSchema, dryRun:z.boolean().optional(),
  expectedRevision:z.number().int().nonnegative().optional(),
}).strict();

export type CityPlan = z.infer<typeof cityPlanSchema>;
export type PlanCommand = z.infer<typeof planCommandSchema>;
export type PlanPoint = z.infer<typeof point>;
export type PlanLine = z.infer<typeof line>;
export type PlanZone = z.infer<typeof zone>;
const airfield = z.object({
  id, name:name.optional(), runways: runwayCountSchema.optional(), sizeMeters:z.tuple([length,length]).optional(),
  position:xy.optional(), bearing:value.min(-360).max(360).optional(),
  policy:z.enum(['auto','near','strict']).optional(), radiusMeters:value.positive().max(5000).optional(),
  entrance:z.enum(['front','back']).optional(),
}).strict().refine(p=>p.position||!p.policy||p.policy==='auto','指定位置或范围需要城市图坐标')
  .refine(p=>p.policy!=='near'||p.radiusMeters,'小范围选址需要半径');
const ref = z.string().trim().min(1).max(512);
export const aviationSchema = z.object({
  mapId:ref, id, expectedRevision:z.number().int().nonnegative().optional(), dryRun:z.boolean().optional(),
  cities:z.array(z.object({
    nodeId:ref, count:value.int().min(0).max(4).optional(),
    airports:z.array(airfield).min(1).max(4).optional(),
  }).strict().refine(c=>!c.airports||c.count===undefined,'指定机场列表时无需再指定总数')).max(24).optional(),
  routes:z.array(z.object({id,name,fromId:ref,toId:ref,via:z.array(xy).max(16).optional()}).strict()).max(100).optional(),
  autoRoutes:z.boolean().optional(),
}).strict().superRefine((p,ctx)=>{
  const cities=p.cities?.map(c=>c.nodeId)??[];
  const refs=[...p.cities?.flatMap(c=>c.airports?.map(a=>a.id)??[])??[],...p.routes?.map(r=>r.id)??[]];
  if(new Set(cities).size!==cities.length||new Set(refs).size!==refs.length)
    ctx.addIssue({code:'custom',message:'城市不能重复，机场和航线编号必须互不重复'});
});
export type AviationCommand=z.infer<typeof aviationSchema>;
export interface AviationReport {
  id:string;
  affectedNodes:string[];
  cities:{nodeId:string; demand:number; target:number; reason?:string}[];
  airports:{id:string; name:string; cityId:string; position:Vec2; runways:number; site?:Vec2[]; nodeId?:string}[];
  routes:{id:string; name:string; fromId:string; toId:string; distanceKm:number}[];
}
export interface AviationResponse extends Omit<PlanResponse,'report'> { report?:AviationReport }
export interface PlanReport {
  /** All affected atlas nodes, including the active city. Same for preview and commit. */
  affectedNodes?:string[];
  id:string;
  sites:{id:string; layerId:string; partId?:string; elevationMeters?:number; position:Vec2; entrance:Vec2; offsetMeters:number; footprint:Vec2[]; accessId?:string}[];
  paths:{id:string; layerId:string; points:Vec2[]}[];
  zones:{id:string; layerId:string; parcels:number; buildings:number}[];
  links:string[];
  rebuiltBlocks:number;
}
export interface PlanResponse {
  mapId:string;
  revision:number;
  applied:boolean;
  report?:PlanReport;
  conflict?:{id:string; reason:string};
}
