import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyStage } from '../changes/plan.js';
import { openReview } from '../changes/session.js';
import { digest } from '../policy/values.js';
import { operators, promises, topologyModel, viableChange } from '../examples/scenario.js';

const at = '2026-12-03T01:00:00.000Z';
const author = 'net-operator';
const auditor = 'security-reviewer';
const recorder = 'field-observer';
const error = code => exception => exception.code === code;
const period = { from: '2026-12-03T00:00:00.000Z', until: '2026-12-03T02:00:00.000Z' };

function record(id, source, from, to, signal, extra = {}) {
  return { id, source, from, to, protocol: 'tcp', port: 443, signal,
    observedAt: '2026-12-03T00:30:00.000Z', ...extra };
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-joint-'));
  const file = join(dir, 'review.sqlite');
  const topology = topologyModel();
  const api = openReview(file, () => at);
  const original = api.initialize({ topology, contracts: promises, operators });
  t.after(() => {
    api.close();
    rmSync(dir, { force: true, recursive: true });
  });
  return { file, topology, original, api: () => api };
}

test('登记双边证据要求，晚报的终端记录补上仍缺条件', t => {
  const f = setup(t);
  const api = f.api();
  assert.throws(() => api.requireEvidence(author, { requirements: [] }), error('unauthorized_role'));
  assert.throws(() => api.requireEvidence(auditor, { requirements: [
    { contract: 'ghost', sources: ['boundary'], ...period }
  ] }), error('unknown_contract'));
  assert.throws(() => api.requireEvidence(auditor, { requirements: [
    { contract: 'public-separated', sources: [], ...period }
  ] }), error('invalid_array'));
  const requirements = [
    { contract: 'public-separated', sources: ['boundary', 'terminal'], ...period },
    { contract: 'vehicle-to-dispatch', sources: ['terminal', 'boundary'], ...period }
  ];
  const registered = api.requireEvidence(auditor, { requirements });
  assert.equal(registered.replayed, false);
  assert.deepEqual(registered.requirements.map(item => item.contract),
    ['public-separated', 'vehicle-to-dispatch']);
  assert.deepEqual(registered.requirements[0].sources, ['boundary', 'terminal']);
  assert.equal(api.requireEvidence(auditor, { requirements }).replayed, true);

  const base = f.original.current;
  const boundarySet = { snapshot: base, ...period, observations: [
    record('edge-car-one', 'boundary', 'car-one', 'dispatch', 'forwarded', { device: 'radio', rule: 'vehicle-dispatch' }),
    record('edge-car-two', 'boundary', 'car-two', 'dispatch', 'forwarded', { device: 'radio', rule: 'vehicle-dispatch' }),
    record('edge-block', 'boundary', 'booking', 'handover', 'blocked', { device: 'radio', rule: 'blocked-portal' })
  ] };
  assert.throws(() => api.submitEvidence(author, boundarySet), error('unauthorized_role'));
  assert.throws(() => api.submitEvidence(recorder, { ...boundarySet, snapshot: 'a'.repeat(64) }),
    error('missing_snapshot'));
  const first = api.submitEvidence(recorder, boundarySet);
  assert.equal(first.replayed, false);
  const initial = new Map(first.effects.map(item => [item.contract, item]));
  assert.equal(initial.get('vehicle-to-dispatch').after, 'pending');
  assert.deepEqual(initial.get('vehicle-to-dispatch').filled.map(item => item.condition),
    ['boundary-forwarded', 'boundary-forwarded']);
  assert.equal(initial.get('public-separated').after, 'confirmed');

  const joint = api.reviewEvidence();
  assert.equal(joint.snapshot, base);
  const vehicle = joint.contracts.find(item => item.contract === 'vehicle-to-dispatch');
  assert.equal(vehicle.status, 'pending');
  assert.equal(vehicle.missing.length, 2);
  assert.ok(vehicle.missing.every(item => item.condition === 'terminal-delivered' && item.side === 'terminal'));
  assert.deepEqual(vehicle.missing[0].periods, [[period.from, period.until]]);
  assert.deepEqual(vehicle.flows.map(item => item.status), ['pending', 'pending']);
  assert.equal(joint.contracts.find(item => item.contract === 'public-separated').status, 'confirmed');

  const second = api.submitEvidence(recorder, { snapshot: base, ...period, observations: [
    record('end-car-one', 'terminal', 'car-one', 'dispatch', 'delivered'),
    record('end-car-two', 'terminal', 'car-two', 'dispatch', 'delivered'),
    record('end-booking', 'terminal', 'booking', 'handover', 'no-response')
  ] });
  const filled = new Map(second.effects.map(item => [item.contract, item]));
  assert.equal(filled.get('vehicle-to-dispatch').before, 'pending');
  assert.equal(filled.get('vehicle-to-dispatch').after, 'confirmed');
  assert.deepEqual(filled.get('vehicle-to-dispatch').filled.map(item => item.condition),
    ['terminal-delivered', 'terminal-delivered']);
  const reviewed = api.reviewEvidence();
  assert.equal(reviewed.passed, true);
  assert.equal(reviewed.sets.length, 2);
  assert.ok(reviewed.contracts.every(item => item.status === 'confirmed'));
  assert.equal(reviewed.contracts.find(item => item.contract === 'public-separated').claims.length, 0);
  assert.equal(api.submitEvidence(recorder, { snapshot: base, ...period, observations: [
    record('end-car-one', 'terminal', 'car-one', 'dispatch', 'delivered'),
    record('end-car-two', 'terminal', 'car-two', 'dispatch', 'delivered'),
    record('end-booking', 'terminal', 'booking', 'handover', 'no-response')
  ] }).replayed, true);
  assert.deepEqual(api.verifyRecords().issues, []);
  assert.deepEqual(api.history({ limit: 30 }).entries.map(row => row.entry.kind),
    ['initialized', 'evidence-required', 'evidence-submitted', 'evidence-submitted']);
});

test('同一配置段的真实分歧阻止阶段完成，其他承诺独立得到结论', t => {
  const f = setup(t);
  const api = f.api();
  const plan = viableChange(f.topology);
  const registered = api.register(author, plan);
  api.approve(auditor, plan.id, registered.review.candidate);
  const stageOne = applyStage(f.topology, plan.stages[0]);
  api.observe(recorder, plan.id, { step: 1, topology: stageOne });
  const stageOneHash = digest(stageOne);
  api.requireEvidence(auditor, { requirements: [
    { contract: 'public-separated', sources: ['boundary', 'terminal'], ...period },
    { contract: 'vehicle-to-dispatch', sources: ['boundary', 'terminal'], ...period }
  ] });
  api.submitEvidence(recorder, { snapshot: stageOneHash, ...period, observations: [
    record('edge-block', 'boundary', 'booking', 'handover', 'blocked', { device: 'radio', rule: 'blocked-portal' }),
    record('edge-car-one', 'boundary', 'car-one', 'dispatch', 'forwarded',
      { device: 'radio', rule: 'vehicle-dispatch-renamed' }),
    record('edge-car-two', 'boundary', 'car-two', 'dispatch', 'forwarded',
      { device: 'radio', rule: 'vehicle-dispatch-renamed' })
  ] });
  const submitted = api.submitEvidence(recorder, { snapshot: stageOneHash, ...period, observations: [
    record('end-car-one', 'terminal', 'car-one', 'dispatch', 'delivered'),
    record('end-car-two', 'terminal', 'car-two', 'dispatch', 'delivered'),
    record('end-booking', 'terminal', 'booking', 'handover', 'delivered')
  ] });
  const effects = new Map(submitted.effects.map(item => [item.contract, item]));
  assert.equal(effects.get('public-separated').before, 'confirmed');
  assert.equal(effects.get('public-separated').after, 'conflict');
  assert.equal(effects.get('vehicle-to-dispatch').after, 'confirmed');

  const joint = api.reviewEvidence();
  assert.equal(joint.passed, false);
  const separated = joint.contracts.find(item => item.contract === 'public-separated');
  assert.equal(separated.status, 'conflict');
  assert.deepEqual(separated.claims.map(item => item.record).sort(), ['edge-block', 'end-booking']);
  assert.ok(separated.claims.every(item => item.actor === recorder && typeof item.set === 'string'));
  assert.equal(joint.contracts.find(item => item.contract === 'vehicle-to-dispatch').status, 'confirmed');

  const stageTwo = applyStage(stageOne, plan.stages[1]);
  const held = api.observe(recorder, plan.id, { step: 2, topology: stageTwo });
  assert.equal(held.status, 'evidence-hold');
  assert.equal(held.cursor, 1);
  assert.equal(held.observations.at(-1).hold, 'evidence');
  assert.deepEqual(held.observations.at(-1).contracts, [{ contract: 'public-separated', status: 'conflict' }]);
  assert.equal(api.status().current, stageOneHash);
  assert.equal(api.observe(recorder, plan.id, { step: 2, topology: stageTwo }).status, 'evidence-hold');
  assert.throws(() => api.reconcile(auditor, plan.id, { topology: stageOne, reason: '尝试恢复' }),
    error('no_halted_change'));
  const status = api.status(plan.id);
  assert.equal(status.plan.status, 'evidence-hold');
  assert.equal(status.evidence.passed, false);
  assert.ok(status.evidence.contracts.some(item => item.contract === 'public-separated'
    && item.status === 'conflict'));
  assert.ok(status.evidence.contracts.some(item => item.contract === 'vehicle-to-dispatch'
    && item.status === 'confirmed'));
  assert.deepEqual(api.verifyRecords().issues, []);
  assert.ok(api.history({ limit: 30 }).entries.some(row => row.entry.kind === 'evidence-held'));
});

test('跨阶段或没有共同观察区间的材料不能混用', t => {
  const f = setup(t);
  const api = f.api();
  api.requireEvidence(auditor, { requirements: [
    { contract: 'public-separated', sources: ['boundary'], ...period },
    { contract: 'vehicle-to-dispatch', sources: ['boundary', 'terminal'], ...period }
  ] });
  const base = f.original.current;
  api.submitEvidence(recorder, { snapshot: base, from: period.from, until: '2026-12-03T01:00:00.000Z',
    observations: [
      record('edge-car-one', 'boundary', 'car-one', 'dispatch', 'forwarded',
        { device: 'radio', rule: 'vehicle-dispatch' }),
      record('edge-car-two', 'boundary', 'car-two', 'dispatch', 'forwarded',
        { device: 'radio', rule: 'vehicle-dispatch' })
    ] });
  const late = api.submitEvidence(recorder, { snapshot: base,
    from: '2026-12-03T01:30:00.000Z', until: '2026-12-03T02:30:00.000Z', observations: [
      record('end-car-one', 'terminal', 'car-one', 'dispatch', 'delivered',
        { observedAt: '2026-12-03T01:45:00.000Z' }),
      record('end-car-two', 'terminal', 'car-two', 'dispatch', 'delivered',
        { observedAt: '2026-12-03T01:45:00.000Z' })
    ] });
  const lateVehicle = late.effects.find(item => item.contract === 'vehicle-to-dispatch');
  assert.equal(lateVehicle.after, 'pending');
  assert.deepEqual(lateVehicle.filled.find(item => item.condition === 'terminal-delivered').periods,
    [['2026-12-03T01:30:00.000Z', period.until]]);
  const vehicle = api.reviewEvidence(base).contracts.find(item => item.contract === 'vehicle-to-dispatch');
  assert.equal(vehicle.status, 'pending');
  assert.deepEqual(vehicle.missing.find(item => item.condition === 'terminal-delivered').periods,
    [[period.from, '2026-12-03T01:30:00.000Z']]);
  assert.deepEqual(vehicle.missing.find(item => item.condition === 'boundary-forwarded').periods,
    [['2026-12-03T01:00:00.000Z', period.until]]);
  assert.ok(vehicle.excluded.some(item => item.reason === 'no_common_window'
    && item.records.includes('end-car-one')));
  assert.ok(vehicle.excluded.some(item => item.reason === 'no_common_window'
    && item.records.includes('edge-car-one')));

  api.submitEvidence(recorder, { snapshot: base, ...period, observations: [
    record('end-booking', 'terminal', 'booking', 'handover', 'no-response')
  ] });
  const separated = api.reviewEvidence(base).contracts.find(item => item.contract === 'public-separated');
  assert.equal(separated.status, 'pending');
  assert.deepEqual(separated.missing.map(item => item.condition), ['boundary-blocked']);
  assert.ok(separated.excluded.some(item => item.reason === 'source_not_allowed'
    && item.records.includes('end-booking')));

  const plan = viableChange(f.topology);
  const registered = api.register(author, plan);
  api.approve(auditor, plan.id, registered.review.candidate);
  const stageOne = applyStage(f.topology, plan.stages[0]);
  api.observe(recorder, plan.id, { step: 1, topology: stageOne });
  api.submitEvidence(recorder, { snapshot: digest(stageOne), ...period, observations: [
    record('next-car-one', 'terminal', 'car-one', 'dispatch', 'delivered'),
    record('next-car-two', 'terminal', 'car-two', 'dispatch', 'delivered')
  ] });
  const baseVehicle = api.reviewEvidence(base).contracts.find(item => item.contract === 'vehicle-to-dispatch');
  assert.ok(baseVehicle.excluded.some(item => item.reason === 'different_snapshot'
    && item.records.includes('next-car-one')));
  const stageVehicle = api.reviewEvidence(digest(stageOne)).contracts
    .find(item => item.contract === 'vehicle-to-dispatch');
  assert.equal(stageVehicle.status, 'pending');
  assert.equal(stageVehicle.missing.filter(item => item.condition === 'boundary-forwarded').length, 2);
  assert.ok(stageVehicle.excluded.some(item => item.reason === 'different_snapshot'
    && item.records.includes('edge-car-one')));
  assert.deepEqual(api.verifyRecords().issues, []);
});

test('与审批预测相背离的声明显示为偏离并阻止阶段确认', t => {
  const f = setup(t);
  const api = f.api();
  api.requireEvidence(auditor, { requirements: [
    { contract: 'public-separated', sources: ['boundary', 'terminal'], ...period },
    { contract: 'vehicle-to-dispatch', sources: ['boundary', 'terminal'], ...period }
  ] });
  const base = f.original.current;
  api.submitEvidence(recorder, { snapshot: base, ...period, observations: [
    record('edge-relay', 'boundary', 'car-one', 'dispatch', 'forwarded', { device: 'relay', rule: 'relay-link' }),
    record('edge-wrong-deny', 'boundary', 'booking', 'handover', 'blocked', { device: 'core' })
  ] });
  const joint = api.reviewEvidence(base);
  assert.equal(joint.passed, false);
  assert.equal(joint.contracts.find(item => item.contract === 'vehicle-to-dispatch').status, 'drift');
  const separated = joint.contracts.find(item => item.contract === 'public-separated');
  assert.equal(separated.status, 'drift');
  assert.deepEqual(separated.claims.map(item => item.record), ['edge-wrong-deny']);

  const plan = viableChange(f.topology);
  const registered = api.register(author, plan);
  api.approve(auditor, plan.id, registered.review.candidate);
  const stageOne = applyStage(f.topology, plan.stages[0]);
  assert.equal(api.observe(recorder, plan.id, { step: 1, topology: stageOne }).status, 'observing');
  api.submitEvidence(recorder, { snapshot: digest(stageOne), ...period, observations: [
    record('end-booking', 'terminal', 'booking', 'handover', 'delivered')
  ] });
  const stageTwo = applyStage(stageOne, plan.stages[1]);
  const held = api.observe(recorder, plan.id, { step: 2, topology: stageTwo });
  assert.equal(held.status, 'evidence-hold');
  assert.deepEqual(held.observations.at(-1).contracts, [{ contract: 'public-separated', status: 'drift' }]);
  assert.deepEqual(api.verifyRecords().issues, []);
});

test('账簿核对能发现证据材料与登记要求被改动', t => {
  const f = setup(t);
  const api = f.api();
  api.requireEvidence(auditor, { requirements: [
    { contract: 'public-separated', sources: ['boundary'], ...period }
  ] });
  api.submitEvidence(recorder, { snapshot: f.original.current, ...period, observations: [
    record('edge-block', 'boundary', 'booking', 'handover', 'blocked', { device: 'radio', rule: 'blocked-portal' })
  ] });
  assert.deepEqual(api.verifyRecords().issues, []);
  const store = new DatabaseSync(f.file);
  try {
    store.prepare("UPDATE evidence_sets SET document=json_set(document,'$.observations[0].signal','forwarded')").run();
    assert.ok(api.verifyRecords().issues.some(issue => issue.code === 'evidence_submission_integrity'));
    store.prepare("UPDATE workspace SET state=json_set(state,'$.requirements',json('[]'))").run();
    const altered = api.verifyRecords();
    assert.ok(altered.issues.some(issue => issue.code === 'evidence_submission_integrity'));
    assert.ok(altered.issues.some(issue => issue.code === 'evidence_requirements_changed'));
  } finally {
    store.close();
  }
});
