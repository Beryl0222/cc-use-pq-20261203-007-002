
import {maximum, need, quantity, record, sum, vector} from '../domain/validate.js';
import type {SharedProblem, SharedRules} from '../domain/shared.js';
import {reweightShared} from '../domain/shared.js';
import {allocateJoint, type JointResult} from './shared-allocate.js';

export interface SharedObservation {
  lane: string;
  value: number;
  weight: number;
}

export interface MarginProbe {
  feature: number;
  analytic: number;
  left: number;
  right: number;
  // 双侧斜率不一致 => LP 在该方向上是折点，只存在次梯度区间，不能当作可微梯度。
  kink: boolean;
  interval: [number, number];
  differentiable: boolean;
}

export interface ClassReaction {
  classId: string;
  arrangedBase: number;
  arrangedLeft: number;
  arrangedRight: number;
  // 另一货类因共享上限/保留约束改变而被挤动的量。
  displaced: number;
  // 该货类在各班次占用的左右位移（车道/服务级重分配，货类总量可能不变）。
  serviceShift: number;
  servicesLeft: Record<string, number>;
  servicesRight: Record<string, number>;
}

function serviceByClass(plan: JointResult, reserveClassId: string): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const c of plan.classes) out.set(c.classId, new Map());
  for (const service of plan.services) {
    out.get(reserveClassId)!.set(service.service, service.reserveUsed);
    const flexId = plan.classes.find(c => c.classId !== reserveClassId)!.classId;
    out.get(flexId)!.set(service.service, service.flexUsed);
  }
  return out;
}

export interface SharedMarginReport {
  status: 'computed' | 'kink';
  step: number;
  kinkTolerance: number;
  // 纯运输成本（不含仅用于保留优先级的词法罚项）的双侧取值。
  objectiveBase: number;
  objectiveLeft: number;
  objectiveRight: number;
  // 当前系数下观测残差的加权平方和。
  observationLoss: number;
  probes: MarginProbe[];
  // 允许的局部调价方向（只在双侧可微特征上非零）。
  safePriceDirection: number[];
  blockedFeatures: number[];
  reactions: ClassReaction[];
  fullServicesBase: string[];
  fullServicesLeft: string[];
  fullServicesRight: string[];
  limits: string[];
}

function readObservations(problem: SharedProblem, raw: unknown): SharedObservation[] {
  const d = record(raw, ['observations'], ['step','kink','learningRate','low','high'], '共用拟合请求');
  const keys = new Set(problem.lanes.map(l => l.id));
  const observations = (d.observations as unknown[]).map(value => {
    const o = record(value, ['lane', 'value', 'weight'], [], '观测');
    const lane = String(o.lane);
    need(keys.has(lane), '观测通道未登记：' + lane);
    return {
      lane,
      value: quantity(o.value, 0, 1e6, '观测货量'),
      weight: quantity(o.weight, 1e-8, 1e4, '观测权重'),
    };
  });
  return observations;
}

function classTotals(result: JointResult) {
  return new Map(result.classes.map(c => [c.classId, c.arranged]));
}

// 从一类货物的观测回传对代价的影响：
// 观测残差对特征系数给出目标种子；共享上限与保留约束同时接近改变时，
// 用双侧有限差分检验目标函数是否双侧可微，并显式报告另一货类的分配响应。
export function sharedMargin(
  problem: SharedProblem,
  rules: SharedRules,
  raw: unknown,
): SharedMarginReport {
  const d = record(raw, ['observations'], ['step','kink','learningRate','low','high'], '共用拟合请求');
  const observations = readObservations(problem, raw);
  const step = quantity(d.step ?? rules.step, 1e-9, 1, '差分幅度');
  const kinkTolerance = quantity(d.kink ?? rules.kink, 1e-9, 1, '折点判定');
  const featureCount = problem.features.length;
  need(featureCount > 0, '没有可拟合的代价特征');

  const base = allocateJoint(problem, rules);
  const laneIndex = new Map(problem.lanes.map((l, i) => [l.id, i]));
  const seed = new Float64Array(problem.lanes.length);
  let observationLoss = 0;
  for (const o of observations) {
    const i = laneIndex.get(o.lane)!;
    const residual = base.lanes[i].flow - o.value;
    seed[i] = o.weight * residual;
    observationLoss += o.weight * residual * residual;
  }

  const baseTotals = classTotals(base);
  const limits: string[] = [];
  const probes: MarginProbe[] = [];
  const blockedFeatures: number[] = [];
  const safePriceDirection = new Array(featureCount).fill(0);

  for (let f = 0; f < featureCount; f++) {
    const perturb = (sign: 1 | -1) => {
      const coefficients = problem.coefficients.slice();
      coefficients[f] += sign * step;
      return allocateJoint(reweightShared(problem, coefficients), rules);
    };
    const left = perturb(-1);
    const right = perturb(1);
    // 业务梯度基于纯运输成本；词法罚项只是求解器保证保留优先级的手段，不计入代价响应。
    const slopeLeft = (base.transportCost - left.transportCost) / step;
    const slopeRight = (right.transportCost - base.transportCost) / step;
    // 解析种子梯度：观测残差经通道特征回传到特征系数。
    const analytic = sum(problem.lanes.map((lane, i) => seed[i] * lane.feature[f]));
    const gap = Math.abs(slopeRight - slopeLeft);
    const kink = gap > kinkTolerance;
    const interval: [number, number] = [
      Math.min(slopeLeft, slopeRight),
      Math.max(slopeLeft, slopeRight),
    ];
    if (kink) {
      blockedFeatures.push(f);
      limits.push('特征 ' + problem.features[f] + ' 双侧斜率差 ' + gap.toExponential(3) +
        ' 超过折点判定，只给次梯度区间，禁止单点调价');
    } else {
      safePriceDirection[f] = analytic;
    }
    probes.push({
      feature: f,
      analytic,
      left: slopeLeft,
      right: slopeRight,
      kink,
      interval,
      differentiable: !kink,
    });
  }

  // 用第一个特征方向做跨货类响应对照；若该特征被阻断，记录限制。
  const reactions: ClassReaction[] = [];
  let leftPlan: JointResult | null = null;
  let rightPlan: JointResult | null = null;
  const reserveClassId = problem.classes.find(c => c.reserve)!.id;
  if (featureCount > 0) {
    const f = 0;
    const coefficientsLeft = problem.coefficients.slice();
    coefficientsLeft[f] -= step;
    const coefficientsRight = problem.coefficients.slice();
    coefficientsRight[f] += step;
    leftPlan = allocateJoint(reweightShared(problem, coefficientsLeft), rules);
    rightPlan = allocateJoint(reweightShared(problem, coefficientsRight), rules);
    const leftServices = serviceByClass(leftPlan, reserveClassId);
    const rightServices = serviceByClass(rightPlan, reserveClassId);
    for (const c of problem.classes) {
      const arrangedBase = baseTotals.get(c.id)!;
      const arrangedLeft = classTotals(leftPlan).get(c.id)!;
      const arrangedRight = classTotals(rightPlan).get(c.id)!;
      const ls = leftServices.get(c.id)!;
      const rs = rightServices.get(c.id)!;
      // 服务级位移：双侧方案在各服务占用差的最大绝对值之和。
      let serviceShift = 0;
      const servicesLeft: Record<string, number> = {};
      const servicesRight: Record<string, number> = {};
      for (const service of problem.services) {
        const l = ls.get(service.id) ?? 0;
        const rr = rs.get(service.id) ?? 0;
        servicesLeft[service.id] = l;
        servicesRight[service.id] = rr;
        serviceShift += Math.abs(rr - l);
      }
      reactions.push({
        classId: c.id,
        arrangedBase,
        arrangedLeft,
        arrangedRight,
        displaced: Math.max(Math.abs(arrangedLeft - arrangedBase), Math.abs(arrangedRight - arrangedBase)),
        serviceShift,
        servicesLeft,
        servicesRight,
      });
    }
  }

  const status: SharedMarginReport['status'] = blockedFeatures.length > 0
    ? 'kink'
    : 'computed';
  if (reactions.some(r => r.serviceShift > kinkTolerance)) {
    limits.push('共享上限附近另一货类分配被挤动（服务级位移），局部调价已按双侧联合重算，不可按单货类软分配外推');
  }

  return {
    status,
    step,
    kinkTolerance,
    objectiveBase: base.transportCost,
    objectiveLeft: leftPlan?.transportCost ?? base.transportCost,
    objectiveRight: rightPlan?.transportCost ?? base.transportCost,
    observationLoss,
    probes,
    safePriceDirection,
    blockedFeatures,
    reactions,
    fullServicesBase: base.fullServices,
    fullServicesLeft: leftPlan?.fullServices ?? base.fullServices,
    fullServicesRight: rightPlan?.fullServices ?? base.fullServices,
    limits,
  };
}

// 拟合：沿可微特征做投影梯度步，折点特征保持不动并回传限制。
export function sharedFit(
  problem: SharedProblem,
  rules: SharedRules,
  raw: unknown,
): {coefficients: number[]; report: SharedMarginReport; moved: number; loss: number} {
  const d = record(raw, ['observations'], ['step', 'kink', 'learningRate', 'low', 'high'], '共用拟合请求');
  const report = sharedMargin(problem, rules, raw);
  const n = problem.features.length;
  const low = vector(d.low ?? Array(n).fill(-20), n, -100, 100, '系数下界');
  const high = vector(d.high ?? Array(n).fill(20), n, -100, 100, '系数上界');
  const learningRate = quantity(d.learningRate ?? 1, 1e-6, 100, '学习率');
  const coefficients = problem.coefficients.map((value, f) => {
    if (report.blockedFeatures.includes(f)) return value;
    const next = value - learningRate * report.safePriceDirection[f];
    return Math.max(low[f], Math.min(high[f], next));
  });
  const moved = maximum(coefficients.map((v, f) => Math.abs(v - problem.coefficients[f])));
  const base = allocateJoint(problem, rules);
  const laneIndex = new Map(problem.lanes.map((l, i) => [l.id, i]));
  const loss = sum((d.observations as unknown[]).map(value => {
    const o = value as SharedObservation;
    const i = laneIndex.get(o.lane)!;
    const residual = base.lanes[i].flow - o.value;
    return o.weight * residual * residual;
  }));
  return {coefficients, report, moved, loss};
}
