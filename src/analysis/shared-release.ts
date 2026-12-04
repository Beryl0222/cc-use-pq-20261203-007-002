
import {need, sum} from '../domain/validate.js';
import type {SharedProblem, SharedRules} from '../domain/shared.js';
import {indexShared} from '../domain/shared.js';
import {allocateJoint, checkClassMarginals, type JointResult} from './shared-allocate.js';

export interface LaneRelease {
  lane: string;
  classId: string;
  service: string;
  before: number;
  after: number;
  // 新资料下该通道还能真实消费的量（保持其他流不动）。
  headroom: number;
  // 必须从旧计划退回的量；负值代表新方案反而多安排。
  forcedRelease: number;
}

export interface ServiceRelease {
  service: string;
  beforeUsed: number;
  afterUsed: number;
  capacityAfter: number;
  fullAfter: boolean;
  spareAfter: number;
}

export interface ClassRelease {
  classId: string;
  beforeArranged: number;
  afterArranged: number;
  reservedShortAfter: number;
  // 本货类被安全释放回池子的总量（只统计真实减少）。
  released: number;
}

export interface ReleaseReport {
  state: 'feasible' | 'reservation-infeasible';
  releasedTotal: number;
  lanes: LaneRelease[];
  services: ServiceRelease[];
  classes: ClassRelease[];
  newlyFull: string[];
  reservationFailures: JointResult['reservationFailures'];
  marginals: {ok: true; checked: number};
}

function laneMap(result: JointResult) {
  return new Map(result.lanes.map(l => [l.id, l]));
}

// 先报部分货量后，资料改变能安全释放多少：
// 以旧计划为参照，重新求解新资料，逐通道给出强制退回与剩余可消费量。
export function releaseOnChange(
  before: SharedProblem,
  after: SharedProblem,
  rules: SharedRules,
  previous?: JointResult,
): ReleaseReport {
  const oldPlan = previous ?? allocateJoint(before, rules);
  const newPlan = allocateJoint(after, rules);
  checkClassMarginals(after, newPlan);
  const beforeIndex = indexShared(before);
  const afterIndex = indexShared(after);
  const oldLanes = laneMap(oldPlan);
  const newLanes = laneMap(newPlan);
  need(beforeIndex.classById.size === afterIndex.classById.size, '前后资料的货类集合不一致');

  const headroomByLane = new Map(newPlan.alternatives.map(a => [a.lane, a.headroom]));
  const lanes: LaneRelease[] = after.lanes.map(lane => {
    const oldFlow = oldLanes.get(lane.id)?.flow ?? 0;
    const newFlow = newLanes.get(lane.id)?.flow ?? 0;
    return {
      lane: lane.id,
      classId: lane.classId,
      service: lane.service,
      before: oldFlow,
      after: newFlow,
      headroom: headroomByLane.get(lane.id) ?? 0,
      forcedRelease: Math.max(0, oldFlow - newFlow),
    };
  });

  const oldService = new Map(oldPlan.services.map(s => [s.service, s]));
  const services: ServiceRelease[] = newPlan.services.map(s => ({
    service: s.service,
    beforeUsed: oldService.get(s.service)?.used ?? 0,
    afterUsed: s.used,
    capacityAfter: s.capacity,
    fullAfter: s.full,
    spareAfter: s.spare,
  }));

  const oldClass = new Map(oldPlan.classes.map(c => [c.classId, c]));
  const classes: ClassRelease[] = newPlan.classes.map(c => {
    const previousArranged = oldClass.get(c.classId)?.arranged ?? 0;
    return {
      classId: c.classId,
      beforeArranged: previousArranged,
      afterArranged: c.arranged,
      reservedShortAfter: c.reservedShort,
      released: Math.max(0, previousArranged - c.arranged),
    };
  });

  const oldFull = new Set(oldPlan.fullServices);
  const newlyFull = newPlan.fullServices.filter(s => !oldFull.has(s));
  // 车道级强制退回的总和（同一货类内部改道也计入，因为车位占用真实改变）。
  const releasedTotal = sum(lanes.map(l => l.forcedRelease));

  return {
    state: newPlan.state,
    releasedTotal,
    lanes,
    services,
    classes,
    newlyFull,
    reservationFailures: newPlan.reservationFailures,
    marginals: checkClassMarginals(after, newPlan),
  };
}
