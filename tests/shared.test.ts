
import {strict as a} from 'node:assert';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {readSharedProblem, readSharedRules} from '../src/domain/shared.js';
import {allocateJoint, checkClassMarginals} from '../src/analysis/shared-allocate.js';
import {releaseOnChange} from '../src/analysis/shared-release.js';
import {sharedMargin, sharedFit} from '../src/analysis/shared-margin.js';

const rules = readSharedRules({});

function load(name: string) {
  return readSharedProblem(JSON.parse(readFileSync(new URL('../../examples/' + name, import.meta.url), 'utf8')));
}

function laneFlow(result: ReturnType<typeof allocateJoint>, id: string) {
  return result.lanes.find(l => l.id === id)!.flow;
}

function service(result: ReturnType<typeof allocateJoint>, id: string) {
  return result.services.find(s => s.service === id)!;
}

test('双货类输入校验：恰好一个保留类，引用与归属错误分别拒绝', () => {
  const p = load('shared-before.json');
  a.equal(p.classes.length, 2);
  a.deepEqual(p.classes.map(c => c.reserve), [false, true]);
  a.throws(() => readSharedProblem({...p, classes: p.classes.map(c => ({...c, reserve: false}))}), /保留/);
  const badLane = structuredClone(p);
  badLane.lanes[0] = {...badLane.lanes[0], classId: 'R'};
  a.throws(() => readSharedProblem(badLane), /不属于该货类/);
  const unknown = structuredClone(p);
  unknown.services[0].id = 'sX';
  a.throws(() => readSharedProblem(unknown), /未登记班次/);
  a.throws(() => readSharedProblem({...p, extra: 1}), /未知字段/);
});

test('晚到一笔保留需求后，保留类夺回共用班次并把灵活类挤到替代班次', () => {
  const before = allocateJoint(load('shared-before.json'), rules);
  const after = allocateJoint(load('shared-after.json'), rules);
  checkClassMarginals(load('shared-before.json'), before);
  checkClassMarginals(load('shared-after.json'), after);
  // 保留前：灵活类实际占用 s1 五个车位，保留类只占三个。
  a.ok(laneFlow(before, 'f-s1') > 0);
  a.equal(laneFlow(before, 'r-s1'), 3);
  // 晚到保留（s1 必须兑现 8 单位）后：保留类占满 s1，灵活类在 s1 归零。
  a.equal(laneFlow(after, 'r-s1'), 8);
  a.equal(laneFlow(after, 'f-s1'), 0);
  a.equal(after.classes.find(c => c.reserve)!.reservedMet, 8);
  a.equal(after.classes.find(c => c.reserve)!.reservedShort, 0);
});

test('两类共用同一班次不会重复占用同一车位', () => {
  for (const name of ['shared-before.json', 'shared-after.json']) {
    const result = allocateJoint(load(name), rules);
    for (const s of result.services) {
      a.ok(Math.abs(s.used - s.reserveUsed - s.flexUsed) < 1e-9);
      a.ok(s.used <= s.capacity + 1e-9);
    }
  }
});

test('已满共同容量被显式报告，未满班次给出真实可消费的替代', () => {
  const after = allocateJoint(load('shared-after.json'), rules);
  a.ok(after.fullServices.includes('s1'));
  const s1 = service(after, 's1');
  a.equal(s1.spare, 0);
  // s2 未满，替代通道给出的 headroom 不超过该班次剩余容量。
  const s2 = service(after, 's2');
  for (const alt of after.alternatives.filter(x => x.service === 's2')) {
    a.ok(alt.headroom > 0);
    a.ok(alt.headroom <= s2.spare + 1e-9);
  }
});

test('资料改变能安全释放多少：逐车道强制退回，总量级与车位级同时可核', () => {
  const report = releaseOnChange(load('shared-before.json'), load('shared-after.json'), rules);
  const fS1 = report.lanes.find(l => l.lane === 'f-s1')!;
  const rS2 = report.lanes.find(l => l.lane === 'r-s2')!;
  a.equal(fS1.before, 5);
  a.equal(fS1.after, 0);
  a.equal(fS1.forcedRelease, 5);
  a.equal(rS2.forcedRelease, 5);
  a.equal(report.releasedTotal, 10);
  a.equal(report.marginals.ok, true);
});

test('保留量无法满足时单列缺口，绝不把缺口记成已安排量', () => {
  const infeasible = load('shared-infeasible.json');
  const result = allocateJoint(infeasible, rules);
  a.equal(result.state, 'reservation-infeasible');
  a.equal(result.reservationFailures.length, 1);
  a.equal(result.reservationFailures[0].shortage, 1);
  const reserve = result.classes.find(c => c.reserve)!;
  a.equal(reserve.reservedRequired, 4);
  a.equal(reserve.reservedMet, 3);
  a.equal(reserve.reservedShort, 1);
  // 已安排量只含真实流，保留缺口不得抵充。
  a.ok(reserve.reservedMet <= reserve.arranged + 1e-9);
  a.equal(reserve.arranged, 4);
  checkClassMarginals(infeasible, result);
});

test('每个货类可独立核对自身边际且容量账目守恒', () => {
  const result = allocateJoint(load('shared-after.json'), rules);
  for (const account of result.classes) {
    const laneSum = result.lanes.filter(l => l.classId === account.classId).reduce((n, l) => n + l.flow, 0);
    a.ok(Math.abs(laneSum - account.arranged) < 1e-9);
    a.ok(account.arranged <= account.supplied + 1e-9);
    a.ok(account.arranged <= account.demandCap + 1e-9);
  }
});

test('共享上限与保留约束同时接近改变时，折点只给次梯度区间并阻断调价', () => {
  const report = sharedMargin(load('shared-kink.json'), rules, {
    observations: [{lane: 'f-s1', value: 3, weight: 1}], step: 0.01, kink: 0.02,
  });
  a.equal(report.status, 'kink');
  a.deepEqual(report.blockedFeatures, [0]);
  const probe = report.probes[0];
  a.equal(probe.kink, true);
  a.equal(probe.differentiable, false);
  a.ok(probe.right !== probe.left);
  a.equal(probe.interval[0], Math.min(probe.left, probe.right));
  a.equal(probe.interval[1], Math.max(probe.left, probe.right));
  // 另一货类的服务级分配在双侧微扰间真实改变。
  a.ok(report.reactions.every(r => r.serviceShift > 0));
  a.ok(report.limits.some(m => m.includes('折点')));
});

test('可微点双侧斜率一致，允许局部调价并报告跨货类响应', () => {
  const report = sharedMargin(load('shared-before.json'), rules, {
    observations: [{lane: 'f-s1', value: 4, weight: 1}, {lane: 'r-s1', value: 6, weight: 1}],
    step: 0.01, kink: 0.05,
  });
  a.equal(report.status, 'computed');
  a.deepEqual(report.blockedFeatures, []);
  for (const probe of report.probes) {
    a.equal(probe.kink, false);
    a.ok(Math.abs(probe.left - probe.right) < 0.05);
  }
});

test('拟合端：可微特征更新系数，折点特征保持冻结', () => {
  const differentiable = sharedFit(load('shared-before.json'), rules, {
    observations: [{lane: 'f-s1', value: 4, weight: 1}, {lane: 'r-s1', value: 5, weight: 1}],
    step: 0.01, kink: 0.05, learningRate: 0.1,
  });
  a.equal(differentiable.report.status, 'computed');
  a.ok(differentiable.moved > 0);
  const kink = sharedFit(load('shared-kink.json'), rules, {
    observations: [{lane: 'f-s1', value: 3, weight: 1}], step: 0.01, kink: 0.02, learningRate: 0.1,
  });
  a.equal(kink.report.status, 'kink');
  a.deepEqual(kink.coefficients, load('shared-kink.json').coefficients);
  a.equal(kink.moved, 0);
});

test('班次影子价区分满负荷与空闲，并按货类给各自边际', () => {
  const result = allocateJoint(load('shared-before.json'), rules);
  const s1 = result.shadow.find(s => s.service === 's1')!;
  const s2 = result.shadow.find(s => s.service === 's2')!;
  a.ok(s1.price > 0);
  a.equal(s2.price, 0);
  a.equal(s1.perClass.length, 2);
  a.ok(s1.perClass.every(p => p.price >= 0));
});
