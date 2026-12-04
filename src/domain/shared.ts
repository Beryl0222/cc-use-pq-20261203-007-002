
import {compareId, distinct, dot, id, integer, list, need, quantity, record, sum, vector} from './validate.js';

// 两个货类共用接续班次（服务）的联合分配模型。
// R 类带已确认保留运力（硬下限，只能在指定班次内兑现）；
// F 类只能使用 R 类尚未实际占用的共用容量，联合求解避免重复车位与硬性切分。

export interface SharedClass {
  id: string;
  reserve: boolean;
}

export interface SupplyNode {
  id: string;
  classId: string;
  mass: number;
}

export interface DemandNode {
  id: string;
  classId: string;
  mass: number;
}

export interface Service {
  id: string;
  capacity: number;
}

export interface Lane {
  id: string;
  classId: string;
  from: string;
  service: string;
  to: string;
  base: number;
  feature: number[];
}

export interface Reservation {
  id: string;
  classId: string;
  required: number;
  services: string[];
}

export interface SharedProblem {
  name: string;
  classes: SharedClass[];
  supplies: SupplyNode[];
  demands: DemandNode[];
  services: Service[];
  lanes: Lane[];
  reservations: Reservation[];
  features: string[];
  coefficients: number[];
}

export interface SharedRules {
  tolerance: number;
  visits: number;
  step: number;
  kink: number;
}

const sharedDefaults: SharedRules = {
  tolerance: 1e-9,
  visits: 20_000_000,
  step: 1e-5,
  kink: 1e-6,
};

function readClass(value: unknown): SharedClass {
  const d = record(value, ['id', 'reserve'], [], '货类');
  need(typeof d.reserve === 'boolean', '货类保留标记须为布尔值');
  return {id: id(d.id, '货类'), reserve: d.reserve};
}

function readSupply(value: unknown, classes: Set<string>): SupplyNode {
  const d = record(value, ['id', 'classId', 'mass'], [], '供给节点');
  const classId = id(d.classId, '供给货类');
  need(classes.has(classId), '供给引用了未登记货类');
  const mass = quantity(d.mass, 0, 1e6, '供给货量');
  need(mass === 0 || mass >= 1e-4, '非零供给低于输入分辨率');
  return {id: id(d.id, '供给节点'), classId, mass};
}

function readDemand(value: unknown, classes: Set<string>): DemandNode {
  const d = record(value, ['id', 'classId', 'mass'], [], '需求节点');
  const classId = id(d.classId, '需求货类');
  need(classes.has(classId), '需求引用了未登记货类');
  const mass = quantity(d.mass, 0, 1e6, '需求货量');
  need(mass === 0 || mass >= 1e-4, '非零需求低于输入分辨率');
  return {id: id(d.id, '需求节点'), classId, mass};
}

function readService(value: unknown): Service {
  const d = record(value, ['id', 'capacity'], [], '共用班次');
  const capacity = quantity(d.capacity, 0, 1e6, '班次容量');
  need(capacity === 0 || capacity >= 1e-4, '非零班次容量低于输入分辨率');
  return {id: id(d.id, '班次'), capacity};
}

function readLane(value: unknown, ctx: {
  classes: Set<string>; supplies: Set<string>; demands: Set<string>;
  services: Set<string>; features: number;
}): Lane {
  const d = record(value, ['id', 'classId', 'from', 'service', 'to', 'base', 'feature'], [], '接续通道');
  const classId = id(d.classId, '通道货类');
  const from = id(d.from, '通道供给');
  const service = id(d.service, '通道班次');
  const to = id(d.to, '通道需求');
  need(ctx.classes.has(classId), '通道引用了未登记货类');
  need(ctx.supplies.has(from), '通道引用了未登记供给');
  need(ctx.demands.has(to), '通道引用了未登记需求');
  need(ctx.services.has(service), '通道引用了未登记班次');
  return {
    id: id(d.id, '通道'),
    classId, from, service, to,
    base: quantity(d.base, -500, 500, '通道基础代价'),
    feature: vector(d.feature, ctx.features, -50, 50, '通道代价特征'),
  };
}

function readReservation(value: unknown, ctx: {
  classes: Map<string, SharedClass>; services: Set<string>;
}): Reservation {
  const d = record(value, ['id', 'classId', 'required', 'services'], [], '保留运力');
  const classId = id(d.classId, '保留货类');
  const owner = ctx.classes.get(classId);
  need(owner, '保留运力引用了未登记货类');
  need(owner.reserve, '只有标记保留的货类可以登记保留运力');
  const required = quantity(d.required, 1e-4, 1e6, '保留货量');
  const services = distinct(list(d.services, 1, 400, '可兑现班次', v => id(v, '保留班次')), v => v, '保留班次');
  need(services.every(s => ctx.services.has(s)), '保留运力引用了未登记班次');
  return {id: id(d.id, '保留条目'), classId, required, services};
}

export function readSharedProblem(value: unknown): SharedProblem {
  const d = record(value, [
    'name', 'classes', 'supplies', 'demands', 'services', 'lanes',
    'reservations', 'features', 'coefficients',
  ], [], '共用接续算例');
  const features = distinct(list(d.features, 0, 20, '特征', v => id(v, '特征')), v => v, '特征');
  const classes = distinct(list(d.classes, 2, 2, '货类', readClass), v => v.id, '货类');
  need(classes.filter(c => c.reserve).length === 1, '须恰好有一个标记保留的货类');
  const classIds = new Set(classes.map(c => c.id));
  const supplies = distinct(list(d.supplies, 1, 800, '供给节点', v => readSupply(v, classIds)), v => v.id, '供给节点');
  const demands = distinct(list(d.demands, 1, 800, '需求节点', v => readDemand(v, classIds)), v => v.id, '需求节点');
  const services = distinct(list(d.services, 1, 400, '共用班次', readService), v => v.id, '班次');
  const supplyIds = new Set(supplies.map(s => s.id));
  const demandIds = new Set(demands.map(s => s.id));
  const serviceIds = new Set(services.map(s => s.id));
  const lanes = distinct(list(d.lanes, 1, 30000, '接续通道', v => readLane(v, {
    classes: classIds, supplies: supplyIds, demands: demandIds,
    services: serviceIds, features: features.length,
  })), v => v.id, '通道');
  distinct(lanes, v => v.classId + ':' + v.from + ':' + v.service + ':' + v.to, '通道两端组合');
  for (const lane of lanes) {
    const supply = supplies.find(s => s.id === lane.from)!;
    const demand = demands.find(s => s.id === lane.to)!;
    need(supply.classId === lane.classId, '通道供给不属于该货类');
    need(demand.classId === lane.classId, '通道需求不属于该货类');
  }
  const classMap = new Map(classes.map(c => [c.id, c]));
  const reservations = distinct(list(d.reservations, 0, 100, '保留运力', v => readReservation(v, {
    classes: classMap, services: serviceIds,
  })), v => v.id, '保留条目');
  const coefficients = vector(d.coefficients, features.length, -100, 100, '特征系数');
  return {
    name: id(d.name, '算例'),
    classes: classes.sort((a, b) => compareId(a.id, b.id)),
    supplies: supplies.sort((a, b) => compareId(a.id, b.id)),
    demands: demands.sort((a, b) => compareId(a.id, b.id)),
    services: services.sort((a, b) => compareId(a.id, b.id)),
    lanes: lanes.sort((a, b) => compareId(a.id, b.id)),
    reservations: reservations.sort((a, b) => compareId(a.id, b.id)),
    features,
    coefficients,
  };
}

export function readSharedRules(value: unknown = {}): SharedRules {
  const d = record(value, [], Object.keys(sharedDefaults), '共用求解选项');
  return {
    tolerance: quantity(d.tolerance ?? sharedDefaults.tolerance, 1e-12, 1e-3, '残差上限'),
    visits: integer(d.visits ?? sharedDefaults.visits, 0, 300_000_000, '访问限额'),
    step: quantity(d.step ?? sharedDefaults.step, 1e-9, 1, '差分幅度'),
    kink: quantity(d.kink ?? sharedDefaults.kink, 1e-9, 1, '折点判定'),
  };
}

export function laneCosts(problem: SharedProblem): Float64Array {
  return Float64Array.from(problem.lanes, lane => lane.base + dot(lane.feature, problem.coefficients));
}

export function reweightShared(problem: SharedProblem, values: number[]): SharedProblem {
  const coefficients = vector(values, problem.features.length, -100, 100, '新系数');
  return {...problem, coefficients};
}

// 稳定索引：外部全部按编号引用，内部按下标访问。
export interface SharedIndex {
  classById: Map<string, number>;
  supplyById: Map<string, number>;
  demandById: Map<string, number>;
  serviceById: Map<string, number>;
  laneById: Map<string, number>;
  reserveClass: number;
  lanesByClass: number[][];
  lanesByService: number[][];
  reservationByClass: number[][];
  supplyTotal: number[];
  demandTotal: number[];
}

export function indexShared(problem: SharedProblem): SharedIndex {
  const classById = new Map(problem.classes.map((c, i) => [c.id, i]));
  const supplyById = new Map(problem.supplies.map((s, i) => [s.id, i]));
  const demandById = new Map(problem.demands.map((s, i) => [s.id, i]));
  const serviceById = new Map(problem.services.map((s, i) => [s.id, i]));
  const laneById = new Map(problem.lanes.map((s, i) => [s.id, i]));
  const reserveClass = problem.classes.findIndex(c => c.reserve);
  const lanesByClass = problem.classes.map(() => [] as number[]);
  const lanesByService = problem.services.map(() => [] as number[]);
  problem.lanes.forEach((lane, i) => {
    lanesByClass[classById.get(lane.classId)!].push(i);
    lanesByService[serviceById.get(lane.service)!].push(i);
  });
  const reservationByClass = problem.classes.map(() => [] as number[]);
  problem.reservations.forEach((r, i) => reservationByClass[classById.get(r.classId)!].push(i));
  const supplyTotal = problem.classes.map(c =>
    sum(problem.supplies.filter(s => s.classId === c.id).map(s => s.mass)));
  const demandTotal = problem.classes.map(c =>
    sum(problem.demands.filter(s => s.classId === c.id).map(s => s.mass)));
  return {
    classById, supplyById, demandById, serviceById, laneById, reserveClass,
    lanesByClass, lanesByService, reservationByClass, supplyTotal, demandTotal,
  };
}
