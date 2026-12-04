
import {need, sum} from '../domain/validate.js';
import type {SharedProblem} from '../domain/shared.js';
import {indexShared, laneCosts, type SharedIndex} from '../domain/shared.js';
import {Residual} from './flow.js';

// 联合网络（保留货类 R 与灵活货类 F 共用班次容量）：
//   S -> 供给 i -> 通道节点 L_k（带代价）-> 需求入口 DIn_j
//     -> DOut_j（需求上限）-> 类-班次节点 CS(c,s)
//     -> 班次计量 M(s)（共用容量上限）-> T
// CS(R,s)->M(s) 可带下界，用于把已确认保留运力钉在可兑现班次内。

interface CostEdge {
  to: number;
  back: number;
  cap: number;
  cost: number;
  lower: number;
  tag: string;
}

class Heap {
  private readonly queue: {at: number; length: number}[] = [];
  get size() {return this.queue.length;}

  push(at: number, priority: number) {
    const q = this.queue;
    let offset = q.length;
    q.push({at, length: priority});
    while (offset > 0) {
      const parent = (offset - 1) >> 1;
      if (q[parent].length <= q[offset].length) break;
      [q[parent], q[offset]] = [q[offset], q[parent]];
      offset = parent;
    }
  }

  pop() {
    const q = this.queue;
    const first = q[0];
    const tail = q.pop()!;
    if (q.length === 0) return first;
    q[0] = tail;
    for (let offset = 0;;) {
      const left = offset * 2 + 1;
      const right = left + 1;
      if (left >= q.length) break;
      const minimum = right < q.length && q[right].length < q[left].length ? right : left;
      if (q[offset].length <= q[minimum].length) break;
      [q[offset], q[minimum]] = [q[minimum], q[offset]];
      offset = minimum;
    }
    return first;
  }
}
export interface EdgeRef {from: number; offset: number; tag: string}

export class CostNetwork {
  readonly nodes: CostEdge[][] = [];
  private readonly balance: number[] = [];
  readonly epsilon: number;

  constructor(readonly size: number, epsilon: number) {
    for (let i = 0; i < size; i++) {
      this.nodes.push([]);
      this.balance.push(0);
    }
    this.epsilon = epsilon;
  }

  add(from: number, to: number, lower: number, upper: number, cost: number, tag = ''): EdgeRef {
    need(lower <= upper + this.epsilon, '边下界超过上界');
    const forward: CostEdge = {to, cap: upper - lower, cost, lower, back: this.nodes[to].length, tag};
    const reverse: CostEdge = {to: from, cap: 0, cost: -cost, lower: 0, back: this.nodes[from].length, tag: tag + ':rev'};
    this.nodes[from].push(forward);
    this.nodes[to].push(reverse);
    if (lower > 0) {
      this.balance[from] -= lower;
      this.balance[to] += lower;
    }
    return {from, offset: this.nodes[from].length - 1, tag};
  }

  sent(ref: EdgeRef): number {
    const edge = this.nodes[ref.from][ref.offset];
    return edge.lower + this.nodes[edge.to][edge.back].cap;
  }

  // 下界可行性：附加 T->S 回流边闭合平衡，再对全部节点按平衡量附加超源/超汇做最大流，
  // 返回是否全部强制流可安放。balance[v]>0 表示该节点因下界净流入而需要额外流出。
  satisfyLowerBounds(source: number, sink: number): {feasible: boolean; forced: number; extra: EdgeRef[]; returnEdge: EdgeRef} {
    const originalSize = this.nodes.length;
    const bound = this.infiniteCap();
    // 先补齐超源/超汇节点，保证之后加边的反向边索引稳定。
    const ss = originalSize;
    const tt = ss + 1;
    this.nodes.push([], []);
    this.balance.push(0, 0);
    // 回流边让强制流在转换网络中能从原汇点回到原源点，形成闭合环流。
    const returnEdge = this.add(sink, source, 0, bound, 0, 'return-t-s');
    const extra: EdgeRef[] = [];
    let forced = 0;
    for (let v = 0; v < originalSize; v++) {
      if (this.balance[v] > this.epsilon) {
        extra.push(this.add(ss, v, 0, this.balance[v], 0, 'super-in'));
        forced += this.balance[v];
      } else if (this.balance[v] < -this.epsilon) {
        extra.push(this.add(v, tt, 0, -this.balance[v], 0, 'super-out'));
      }
    }
    const dinic = new Residual(tt + 1, this.epsilon);
    const refs: {from: number; offset: number}[][] = [];
    for (let u = 0; u <= tt; u++) {
      refs.push([]);
      for (const edge of this.nodes[u]) {
        refs[u].push(dinic.add(u, edge.to, edge.cap));
      }
    }
    const moved = dinic.solve(ss, tt, forced);
    // 把 Dinic 上的流量回写到本网络的残差容量。
    for (let u = 0; u <= tt; u++) {
      for (const [i, edge] of this.nodes[u].entries()) {
        const flow = dinic.sent(refs[u][i]);
        if (flow > this.epsilon) {
          edge.cap -= flow;
          this.nodes[edge.to][edge.back].cap += flow;
        }
      }
    }
    return {feasible: forced - moved <= this.epsilon, forced, extra, returnEdge};
  }

  // 下界安放完成后移除超源/超汇与回流边，避免它们在后续增广中形成环流、
  // 污染车道边的真实交付量。下界流已固化在真实边的残差容量中。
  removeAuxiliaryEdges() {
    for (const edges of this.nodes) {
      for (const edge of edges) {
        if (CostNetwork.isAuxiliary(edge.tag)) {
          edge.cap = 0;
          this.nodes[edge.to][edge.back].cap = 0;
        }
      }
    }
  }

  private infiniteCap(): number {
    let total = 0;
    for (const edges of this.nodes) for (const edge of edges) {
      if (Number.isFinite(edge.cap) && edge.cap > 0) total += edge.cap;
    }
    return Math.max(1, total) + 1;
  }

  private static isAuxiliary(tag: string): boolean {
    return tag === 'return-t-s' || tag === 'return-t-s:rev' ||
      tag === 'super-in' || tag === 'super-in:rev' ||
      tag === 'super-out' || tag === 'super-out:rev';
  }

  private shortest(source: number, potential: Float64Array) {
    const distance = new Float64Array(this.nodes.length).fill(Infinity);
    const parent = new Int32Array(this.nodes.length).fill(-1);
    const index = new Int32Array(this.nodes.length).fill(-1);
    const open = new Heap();
    open.push(source, 0);
    distance[source] = 0;
    while (open.size) {
      const {at, length} = open.pop();
      if (length > distance[at]) continue;
      for (const [i, edge] of this.nodes[at].entries()) {
        if (edge.cap <= this.epsilon || CostNetwork.isAuxiliary(edge.tag)) continue;
        const reduced = edge.cost + potential[at] - potential[edge.to];
        need(reduced >= -1e-5, '对偶代价误差超出允许范围');
        const alternative = length + Math.max(0, reduced);
        if (alternative >= distance[edge.to] - 1e-11) continue;
        distance[edge.to] = alternative;
        parent[edge.to] = at;
        index[edge.to] = i;
        open.push(edge.to, alternative);
      }
    }
    return {distance, parent, index};
  }

  // 在已满足下界的网络上继续增广，直至没有 S->T 路径或达到目标流量。
  // start 须为可行简化势（所有有残差的边 reduced >= 0）。
  minCostFlowWithStart(source: number, sink: number, target: number, limit: number, start: Float64Array) {
    const potential = Float64Array.from(start);
    let dispatched = 0;
    let steps = 0;
    const paths: number[] = [];
    while (target - dispatched > this.epsilon && steps < limit) {
      const {distance, parent, index} = this.shortest(source, potential);
      if (!Number.isFinite(distance[sink])) break;
      const largest = distance.reduce((bound, d) => Number.isFinite(d) ? Math.max(bound, d) : bound, 0);
      for (let v = 0; v < potential.length; v++) {
        potential[v] += Number.isFinite(distance[v]) ? distance[v] : largest;
      }
      let amount = target - dispatched;
      for (let at = sink; at !== source;) {
        const p = parent[at];
        if (p < 0) {amount = 0; break;}
        amount = Math.min(amount, this.nodes[p][index[at]].cap);
        at = p;
      }
      if (amount <= this.epsilon) break;
      for (let at = sink; at !== source;) {
        const p = parent[at];
        const edge = this.nodes[p][index[at]];
        edge.cap -= amount;
        this.nodes[edge.to][edge.back].cap += amount;
        at = p;
      }
      paths.push(potential[sink] - potential[source]);
      dispatched += amount;
      steps++;
    }
    return {dispatched, steps, potential, paths};
  }

  minCostFlow(source: number, sink: number, target: number, limit: number) {
    return this.minCostFlowWithStart(
      source, sink, target, limit, new Float64Array(this.nodes.length));
  }

  reducedCost(ref: EdgeRef, potential: Float64Array): number {
    const edge = this.nodes[ref.from][ref.offset];
    return edge.cost + potential[ref.from] - potential[edge.to];
  }
}

export interface JointLayout {
  networkSize: number;
  source: number;
  sink: number;
  // 供给资源节点分裂：入口 ->(唯一供给容量边)-> 出口。
  supplyIn: number[];
  supplyOut: number[];
  // 需求资源节点分裂：入口 ->(唯一需求容量边)-> 出口。
  demandIn: number[];
  demandOut: number[];
  // 每条车道完全独立的链节点，车道身份全程不与其他车道共享。
  // 顺序：lanePre ->(代价)-> lanePost -> laneSvcIn -> laneSvcOut -> laneCarry -> 需求入口。
  lanePre: number[];
  lanePost: number[];
  laneSvcIn: number[];
  laneSvcOut: number[];
  laneCarry: number[];
  // 班次容量由所有经过该班次的车道在 laneSvcIn/laneSvcOut 之间的边共享一个预算，
  // 用唯一的班次预算节点强制（见 connectJoint）。
  serviceBudgetIn: number[];
  serviceBudgetOut: number[];
  supplyEdge: EdgeRef[];
  serviceEdge: EdgeRef[];
  demandEdge: EdgeRef[];
  demandSinkEdge: EdgeRef[];
  laneEdge: EdgeRef[];
  // 车道 -> 班次预算入口 / 班次预算出口 -> 车道（每车道独立边）。
  laneServiceIn: (EdgeRef | null)[];
  laneServiceOut: (EdgeRef | null)[];
}

export function buildLayout(problem: SharedProblem, index: SharedIndex): JointLayout {
  const S = problem.services.length;
  const P = problem.supplies.length;
  const D = problem.demands.length;
  const K = problem.lanes.length;
  void index;
  let cursor = 0;
  const source = cursor++;
  const sink = cursor++;
  const supplyIn = Array.from({length: P}, () => cursor++);
  const supplyOut = Array.from({length: P}, () => cursor++);
  const demandIn = Array.from({length: D}, () => cursor++);
  const demandOut = Array.from({length: D}, () => cursor++);
  const lanePre = Array.from({length: K}, () => cursor++);
  const lanePost = Array.from({length: K}, () => cursor++);
  const laneSvcIn = Array.from({length: K}, () => cursor++);
  const laneSvcOut = Array.from({length: K}, () => cursor++);
  const laneCarry = Array.from({length: K}, () => cursor++);
  const serviceBudgetIn = Array.from({length: S}, () => cursor++);
  const serviceBudgetOut = Array.from({length: S}, () => cursor++);
  return {
    networkSize: cursor, source, sink,
    supplyIn, supplyOut, demandIn, demandOut,
    lanePre, lanePost, laneSvcIn, laneSvcOut, laneCarry,
    serviceBudgetIn, serviceBudgetOut,
    supplyEdge: [], serviceEdge: [], demandEdge: [], demandSinkEdge: [], laneEdge: [],
    laneServiceIn: Array.from({length: K}, () => null),
    laneServiceOut: Array.from({length: K}, () => null),
  };
}

export interface JointBuildOptions {
  classFilter?: Set<number>;
  allowedServicesByClass?: Map<number, Set<number>>;
  // 车道服务边的下界（钉住保留运力），键为车道下标字符串。
  lowerByLane?: Map<number, number>;
  // 车道服务边的单位代价（保留货类用词法负权），键为车道下标字符串。
  costByLane?: Map<number, number>;
  infinite: number;
}

export function connectJoint(
  net: CostNetwork,
  problem: SharedProblem,
  index: SharedIndex,
  layout: JointLayout,
  cost: Float64Array,
  options: JointBuildOptions,
) {
  const {sink} = layout;
  const inf = options.infinite;
  // 供给容量边（唯一）。
  problem.supplies.forEach((supply, i) => {
    if (options.classFilter && !options.classFilter.has(index.classById.get(supply.classId)!)) return;
    net.add(layout.source, layout.supplyIn[i], 0, inf, 0, 'supply-in:' + supply.id);
    layout.supplyEdge[i] = net.add(layout.supplyIn[i], layout.supplyOut[i], 0, supply.mass, 0, 'supply:' + supply.id);
  });
  // 需求容量边（唯一）与出口到 T。
  problem.demands.forEach((demand, j) => {
    if (options.classFilter && !options.classFilter.has(index.classById.get(demand.classId)!)) return;
    layout.demandEdge[j] = net.add(layout.demandIn[j], layout.demandOut[j], 0, demand.mass, 0, 'demand:' + demand.id);
    layout.demandSinkEdge[j] = net.add(layout.demandOut[j], sink, 0, inf, 0, 'demand-sink:' + demand.id);
  });
  // 班次共用容量边（唯一）：预算入口 ->(容量)-> 预算出口。
  problem.services.forEach((service, s) => {
    layout.serviceEdge[s] = net.add(
      layout.serviceBudgetIn[s], layout.serviceBudgetOut[s], 0, service.capacity, 0, 'service-cap:' + service.id);
  });
  problem.lanes.forEach((lane, k) => {
    const c = index.classById.get(lane.classId)!;
    const s = index.serviceById.get(lane.service)!;
    if (options.classFilter && !options.classFilter.has(c)) return;
    if (options.allowedServicesByClass) {
      const allowed = options.allowedServicesByClass.get(c);
      if (!allowed || !allowed.has(s)) return;
    }
    const i = index.supplyById.get(lane.from)!;
    const j = index.demandById.get(lane.to)!;
    const lower = options.lowerByLane?.get(k) ?? 0;
    const laneCsCost = options.costByLane?.get(k) ?? 0;
    // 车道完全独立链；班次共用容量通过预算节点强制，但预算边位于车道身份建立之前：
    // 供给出口 -> 车道服务入口 -> 班次预算入口 ->(共用容量)-> 预算出口
    //   -> 车道服务出口(下界/词法罚项) -> 车道前置 ->(运输代价)-> 车道后置
    //   -> 车道承载 -> 需求入口 ->(需求容量)-> 需求出口 -> T。
    net.add(layout.supplyOut[i], layout.laneSvcIn[k], 0, inf, 0, 'supply-svc:' + lane.id);
    layout.laneServiceIn[k] = net.add(
      layout.laneSvcIn[k], layout.serviceBudgetIn[s], 0, inf, 0, 'lane-svc-in:' + lane.id);
    layout.laneServiceOut[k] = net.add(
      layout.serviceBudgetOut[s], layout.laneSvcOut[k], lower, inf, laneCsCost, 'lane-svc-out:' + lane.id);
    net.add(layout.laneSvcOut[k], layout.lanePre[k], 0, inf, 0, 'svc-pre:' + lane.id);
    layout.laneEdge[k] = net.add(layout.lanePre[k], layout.lanePost[k], 0, inf, cost[k], 'lane:' + lane.id);
    net.add(layout.lanePost[k], layout.laneCarry[k], 0, inf, 0, 'post-carry:' + lane.id);
    net.add(layout.laneCarry[k], layout.demandIn[j], 0, inf, 0, 'carry-demand:' + lane.id);
  });
}

// 保留运力可行性：只放保留货类、只走可兑现班次，求最大流并按条目结算缺口。
export interface ReservationScan {
  feasible: boolean;
  totalRequired: number;
  totalReached: number;
  perService: number[];
  entries: {id: string; required: number; reached: number; shortage: number; serviceIds: string[]}[];
  cut: {sourceIds: string[]; serviceIds: string[]; shortage: number} | null;
}

export function scanReservations(problem: SharedProblem, index: SharedIndex): ReservationScan {
  const r = index.reserveClass;
  const eligible = new Set<number>();
  for (const ri of index.reservationByClass[r]) {
    for (const sId of problem.reservations[ri].services) eligible.add(index.serviceById.get(sId)!);
  }
  const layout = buildLayout(problem, index);
  const inf = Math.max(sum(problem.services.map(s => s.capacity)),
    sum(problem.supplies.map(s => s.mass))) + 1;
  const epsilon = Math.max(1e-12, Number.EPSILON * inf * 8);
  const net = new CostNetwork(layout.networkSize, epsilon);
  connectJoint(net, problem, index, layout, new Float64Array(problem.lanes.length), {
    classFilter: new Set([r]),
    allowedServicesByClass: new Map([[r, eligible]]),
    infinite: inf,
  });
  // 零费用网络直接用 Dinic 求最大流。
  const dinic = new Residual(layout.networkSize, epsilon);
  const refs: {from: number; offset: number}[][] = [];
  for (let u = 0; u < net.nodes.length; u++) {
    refs.push([]);
    for (const edge of net.nodes[u]) refs[u].push(dinic.add(u, edge.to, edge.cap));
  }
  const requiredTotal = sum(index.reservationByClass[r].map(ri => problem.reservations[ri].required));
  const moved = dinic.solve(layout.source, layout.sink, requiredTotal);
  for (let u = 0; u < net.nodes.length; u++) {
    for (const [i, edge] of net.nodes[u].entries()) {
      const flow = dinic.sent(refs[u][i]);
      edge.cap -= flow;
      net.nodes[edge.to][edge.back].cap += flow;
    }
  }
  const perService = problem.services.map((_, s) => net.sent(layout.serviceEdge[s]));
  const entries = index.reservationByClass[r].map(ri => {
    const reservation = problem.reservations[ri];
    const reached = sum(reservation.services.map(sId => perService[index.serviceById.get(sId)!]));
    return {
      id: reservation.id,
      required: reservation.required,
      reached,
      shortage: Math.max(0, reservation.required - reached),
      serviceIds: reservation.services.slice(),
    };
  });
  const reachedTotal = sum(entries.map(e => e.reached));
  let cut: ReservationScan['cut'] = null;
  if (requiredTotal - moved > epsilon) {
    const reachable = dinic.reachable();
    cut = {
      sourceIds: problem.supplies
        .filter((s, i) => s.classId === problem.classes[r].id && reachable[layout.supplyIn[i]])
        .map(s => s.id),
      serviceIds: problem.services
        .filter((_, s) => eligible.has(s) && reachable[layout.serviceBudgetIn[s]])
        .map(s => s.id),
      shortage: requiredTotal - moved,
    };
  }
  return {
    feasible: requiredTotal - moved <= epsilon,
    totalRequired: requiredTotal,
    totalReached: Math.min(reachedTotal, requiredTotal),
    perService,
    entries,
    cut,
  };
}

export function totalFlowBound(problem: SharedProblem): number {
  return Math.max(
    sum(problem.supplies.map(s => s.mass)),
    sum(problem.demands.map(d => d.mass)),
    sum(problem.services.map(s => s.capacity)),
  );
}

export {laneCosts};
