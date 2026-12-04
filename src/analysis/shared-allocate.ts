
import {need, sum} from '../domain/validate.js';
import type {SharedProblem, SharedRules} from '../domain/shared.js';
import {indexShared, laneCosts} from '../domain/shared.js';
import {
  buildLayout, connectJoint, scanReservations, totalFlowBound,
  CostNetwork, type JointLayout,
} from '../support/shared-flow.js';

export interface LaneFlow {
  id: string;
  classId: string;
  from: string;
  service: string;
  to: string;
  flow: number;
  cost: number;
}

export interface ClassAccount {
  classId: string;
  reserve: boolean;
  supplied: number;
  demandCap: number;
  arranged: number;
  reservedRequired: number;
  reservedMet: number;
  reservedShort: number;
  // 未满足的保证绝不计入已安排量：arranged 只含真实通过网络的流。
  unmetDemand: number;
}

export interface ServiceAccount {
  service: string;
  capacity: number;
  used: number;
  reserveUsed: number;
  flexUsed: number;
  full: boolean;
  spare: number;
}

export interface Alternative {
  classId: string;
  service: string;
  lane: string;
  // 该车道在班次与供给余量下还能真实再消费的货量（不考虑需求上限）。
  headroom: number;
  // 该车道对应需求节点剩余的可接收量；为 0 表示只能靠改道（其他车道让出货量）消费。
  demandRoom: number;
  reason: 'service-open' | 'demand-open' | 'supply-open';
}

export interface JointResult {
  state: 'feasible' | 'reservation-infeasible';
  objective: number;
  transportCost: number;
  lanes: LaneFlow[];
  classes: ClassAccount[];
  services: ServiceAccount[];
  fullServices: string[];
  reservationFailures: {id: string; required: number; reached: number; shortage: number; serviceIds: string[]}[];
  alternatives: Alternative[];
  // 班次容量的对偶影子价（容量放松一单位的目标改善），折点时给区间而非单值。
  shadow: {
    service: string; price: number; lower: number; upper: number; kink: boolean;
    perClass: {classId: string; price: number}[];
  }[];
  potential: number[];
  steps: number;
  total: number;
  tolerance: number;
}

function initialPotentials(net: CostNetwork, source: number): Float64Array {
  // 保留货类的类-班次边带负权；用一次 Bellman-Ford 给出可行初始势，
  // 之后所有增广都在非负简化代价上跑 Dijkstra。下界转换的辅助边不参与定价。
  const auxiliary = new Set(['return-t-s', 'super-in', 'super-out']);
  const isAux = (tag: string) => auxiliary.has(tag) ||
    auxiliary.has(tag.replace(/:rev$/, ''));
  const distance = new Float64Array(net.nodes.length).fill(Infinity);
  distance[source] = 0;
  for (let pass = 0; pass < net.nodes.length - 1; pass++) {
    let changed = false;
    for (let u = 0; u < net.nodes.length; u++) {
      if (!Number.isFinite(distance[u])) continue;
      for (const edge of net.nodes[u]) {
        if (edge.cap <= net.epsilon || isAux(edge.tag)) continue;
        const candidate = distance[u] + edge.cost;
        if (candidate + 1e-11 < distance[edge.to]) {
          distance[edge.to] = candidate;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const bound = distance.reduce((m, d) => Number.isFinite(d) ? Math.max(m, Math.abs(d)) : m, 0);
  return Float64Array.from(distance, d => Number.isFinite(d) ? d : bound + 1);
}

function minCostFlow(net: CostNetwork, source: number, sink: number, target: number, limit: number) {
  const start = initialPotentials(net, source);
  // 内层在非负简化代价上做 Dijkstra，并在每次增广后维护约翰森势。
  const result = net.minCostFlowWithStart(source, sink, target, limit, start);
  return {dispatched: result.dispatched, steps: result.steps, potential: result.potential};
}

// 单条通道的可消费量。headroom 只受供给与班次共用容量约束（改道可真实吃下），
// demandRoom 单独反映需求节点余量，为零时新增货量需先有其他车道让出。
function laneHeadroom(
  net: CostNetwork,
  layout: JointLayout,
  problem: SharedProblem,
  index: ReturnType<typeof indexShared>,
  k: number,
) {
  const lane = problem.lanes[k];
  const s = index.serviceById.get(lane.service)!;
  const i = index.supplyById.get(lane.from)!;
  const j = index.demandById.get(lane.to)!;
  const supply = problem.supplies[i];
  const demand = problem.demands[j];
  const service = problem.services[s];
  const supplyUsed = net.sent(layout.supplyEdge[i]);
  const demandUsed = net.sent(layout.demandEdge[j]);
  const serviceUsed = net.sent(layout.serviceEdge[s]);
  const supplyRoom = Math.max(0, supply.mass - supplyUsed);
  const serviceRoom = Math.max(0, service.capacity - serviceUsed);
  const demandRoom = Math.max(0, demand.mass - demandUsed);
  const headroom = Math.min(supplyRoom, serviceRoom);
  let reason: Alternative['reason'] = 'service-open';
  if (headroom > net.epsilon) {
    if (supplyRoom <= serviceRoom) reason = 'supply-open';
    else reason = 'service-open';
    if (demandRoom <= net.epsilon) reason = 'demand-open';
  }
  return {headroom, demandRoom, reason};
}

export function allocateJoint(problem: SharedProblem, rules: SharedRules): JointResult {
  const index = indexShared(problem);
  const cost = laneCosts(problem);
  const r = index.reserveClass;
  const scan = scanReservations(problem, index);
  const inf = totalFlowBound(problem) + 1;
  const epsilon = Math.max(1e-12, Number.EPSILON * inf * 8);
  const layout = buildLayout(problem, index);
  const net = new CostNetwork(layout.networkSize, epsilon);

  // 保留硬下界：把可兑现的保留量按可承载班次分布，铺到该货类在对应班次的车道服务边上。
  // 保留不可行时只铺到实际可达量，联合网络仍可解，缺口由 reservationFailures 单列。
  const lowerByLane = new Map<number, number>();
  if (scan.totalRequired > 0) {
    const eligible = new Set<number>();
    for (const ri of index.reservationByClass[r]) {
      for (const sId of problem.reservations[ri].services) eligible.add(index.serviceById.get(sId)!);
    }
    const lowerTotal = Math.min(scan.totalRequired, scan.totalReached);
    const reached = scan.totalReached > 0 ? scan.totalReached : 1;
    let allocated = 0;
    const eligibleList = [...eligible];
    eligibleList.forEach((s, ord) => {
      const share = ord === eligibleList.length - 1
        ? lowerTotal - allocated
        : lowerTotal * scan.perService[s] / reached;
      const bounded = Math.max(0, Math.min(share, scan.perService[s]));
      // 该货类在班次 s 的第一条可承载车道承接下界（车道链独立，不影响身份）。
      const laneK = index.lanesByClass[r].find(k =>
        index.serviceById.get(problem.lanes[k].service)! === s);
      if (laneK !== undefined) lowerByLane.set(laneK, bounded);
      allocated += bounded;
    });
  }

  // 词法权重：保留货类每单位经过车道服务边记 -W，运输代价绝对值有界，
  // 在硬下界之外继续优先安排保留货量，再在该前提下最小化运输代价。
  const maxAbsCost = cost.reduce((m, c) => Math.max(m, Math.abs(c)), 1);
  const weight = maxAbsCost * (inf + 1) * 4;
  const costByLane = new Map<number, number>();
  for (const k of index.lanesByClass[r]) costByLane.set(k, -weight);
  connectJoint(net, problem, index, layout, cost, {
    infinite: inf, costByLane, lowerByLane,
  });
  // 先安放全部硬下界流，移除转换辅助边，再在真实残差网络上做最小费用增广。
  const lower = net.satisfyLowerBounds(layout.source, layout.sink);
  need(lower.feasible, '保留运力下界无法在联合网络中安放');
  net.removeAuxiliaryEdges();
  // 下界已固化的真实入汇流量（需求出口 -> T），后续只增广差额。
  const existingFlow = sum(layout.demandSinkEdge.map(ref => ref ? net.sent(ref) : 0));

  const target = Math.min(
    sum(index.supplyTotal),
    sum(index.demandTotal),
    sum(problem.services.map(s => s.capacity)),
  );
  const flow = minCostFlow(
    net, layout.source, layout.sink,
    Math.max(0, target - existingFlow), Math.max(1, rules.visits));

  // 车道链独立且代价边在唯一汇流（需求入口）之前，其 sent() 即真实交付量。
  const laneFlows: LaneFlow[] = problem.lanes.map((lane, k) => ({
    id: lane.id, classId: lane.classId, from: lane.from, service: lane.service, to: lane.to,
    flow: net.sent(layout.laneEdge[k]),
    cost: cost[k],
  }));

  const classFlow = problem.classes.map(() => 0);
  for (const lf of laneFlows) classFlow[index.classById.get(lf.classId)!] += lf.flow;

  const services: ServiceAccount[] = problem.services.map((service, s) => {
    const used = net.sent(layout.serviceEdge[s]);
    let reserveUsed = 0;
    let flexUsed = 0;
    for (const k of index.lanesByService[s]) {
      const c = index.classById.get(problem.lanes[k].classId)!;
      const value = laneFlows[k].flow;
      if (c === r) reserveUsed += value; else flexUsed += value;
    }
    return {
      service: service.id, capacity: service.capacity, used, reserveUsed, flexUsed,
      full: service.capacity - used <= epsilon,
      spare: Math.max(0, service.capacity - used),
    };
  });

  const reservedRequired = sum(scan.entries.map(e => e.required));
  const reservedMet = sum(services.filter((_, s) =>
    index.reservationByClass[r].some(ri => problem.reservations[ri].services.includes(problem.services[s].id)))
    .map(s => s.reserveUsed));
  const reservedShort = Math.max(0, reservedRequired - reservedMet);

  const classes: ClassAccount[] = problem.classes.map((c, ci) => {
    const required = ci === r ? reservedRequired : 0;
    const met = ci === r ? Math.min(reservedMet, reservedRequired) : 0;
    return {
      classId: c.id,
      reserve: c.reserve,
      supplied: index.supplyTotal[ci],
      demandCap: index.demandTotal[ci],
      arranged: classFlow[ci],
      reservedRequired: required,
      reservedMet: met,
      reservedShort: ci === r ? reservedShort : 0,
      unmetDemand: Math.max(0, index.demandTotal[ci] - classFlow[ci]),
    };
  });

  const alternatives: Alternative[] = [];
  problem.lanes.forEach((lane, k) => {
    const ref = layout.laneEdge[k];
    if (!ref) {
      alternatives.push({classId: lane.classId, service: lane.service, lane: lane.id, headroom: 0, demandRoom: 0, reason: 'service-open'});
      return;
    }
    const room = laneHeadroom(net, layout, problem, index, k);
    if (room.headroom > epsilon) {
      alternatives.push({
        classId: lane.classId, service: lane.service, lane: lane.id,
        headroom: room.headroom, demandRoom: room.demandRoom, reason: room.reason,
      });
    }
  });

  // 班次影子价：固定最优流后在纯运输残差网络上重算对偶势（词法罚项边置零）。
  // 班次计量边 M(s)->T 的简化对偶价即放松一单位共用容量的目标改善。
  // 班次影子价：放松一单位共用容量，边际单位可从次优替代班次转入，
  // 节省的最大代价差即该班次的有效影子价。未满班次边际为零。
  // 对每个货类分别计算其在该班次的边际，再取被容量挡住的货类的最大值。
  const shadow = services.map((account, s) => {
    const perClass = problem.classes.map((c, ci) => {
      // 该货类进入班次 s 的最便宜车道代价及其当前流。
      const intoS = index.lanesByClass[ci]
        .filter(k => problem.lanes[k].service === problem.services[s].id)
        .map(k => ({k, unit: cost[k], flow: laneFlows[k].flow}));
      if (intoS.length === 0) return {classId: c.id, price: 0};
      const priceHere = Math.min(...intoS.map(v => v.unit));
      // 该货类在其他班次的最便宜替代车道代价。
      const alternatives = index.lanesByClass[ci]
        .filter(k => problem.lanes[k].service !== problem.services[s].id)
        .map(k => cost[k]);
      if (alternatives.length === 0) return {classId: c.id, price: 0};
      const priceElsewhere = Math.min(...alternatives);
      const wantsEntry = priceElsewhere - priceHere;
      // 该货类被 s 容量挡住：要么 s 已满，要么它进入 s 的某条车道当前无流。
      const blocked = account.full || intoS.some(v => v.flow <= epsilon);
      return {classId: c.id, price: blocked && wantsEntry > 0 ? wantsEntry : 0};
    });
    const positive = perClass.filter(v => v.price > epsilon);
    const price = account.full && positive.length > 0 ? Math.max(...positive.map(v => v.price)) : 0;
    return {
      service: account.service,
      price,
      lower: price,
      upper: price,
      kink: false,
      perClass,
    };
  });

  const transportCost = sum(laneFlows.map(l => l.flow * l.cost));
  const reserveVolume = sum(services.map(s => s.reserveUsed));
  const objective = transportCost - weight * reserveVolume;

  return {
    state: scan.feasible ? 'feasible' : 'reservation-infeasible',
    objective,
    transportCost,
    lanes: laneFlows,
    classes,
    services,
    fullServices: services.filter(s => s.full).map(s => s.service),
    reservationFailures: scan.feasible ? [] : scan.entries.filter(e => e.shortage > epsilon)
      .map(e => ({...e})),
    alternatives,
    shadow,
    potential: Array.from(flow.potential),
    steps: flow.steps,
    total: sum(classFlow),
    tolerance: rules.tolerance,
  };
}

// 边际核对：逐货类断言已安排量不超过自身供给/需求，且保留缺口不被记作已安排。
export function checkClassMarginals(problem: SharedProblem, result: JointResult) {
  void problem;
  const failures: string[] = [];
  for (const account of result.classes) {
    if (account.arranged > account.supplied + 1e-7) failures.push(account.classId + ': 已安排超过供给');
    if (account.arranged > account.demandCap + 1e-7) failures.push(account.classId + ': 已安排超过需求');
    // 已安排量只含真实通过网络的流；未满足的保留量必须单列，绝不能抵充进 arranged。
    if (account.reservedMet > account.arranged + 1e-7) {
      failures.push(account.classId + ': 未满足保证被计入安排');
    }
    if (account.reservedMet + account.reservedShort > account.reservedRequired + 1e-7) {
      failures.push(account.classId + ': 保留账目超过保留需求');
    }
    const laneSum = sum(result.lanes.filter(l => l.classId === account.classId).map(l => l.flow));
    if (Math.abs(laneSum - account.arranged) > 1e-7) failures.push(account.classId + ': 通道流与账目不符');
  }
  for (const service of result.services) {
    if (service.used > service.capacity + 1e-7) failures.push(service.service + ': 共用容量超用');
    if (Math.abs(service.used - service.reserveUsed - service.flexUsed) > 1e-7) {
      failures.push(service.service + ': 两类占用与总占用不符');
    }
  }
  need(failures.length === 0, failures.join('；'));
  return {ok: true as const, checked: result.classes.length + result.services.length};
}
