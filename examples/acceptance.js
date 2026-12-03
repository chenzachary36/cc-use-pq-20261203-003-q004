import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyStage } from '../changes/plan.js';
import { operators, promises, topologyModel, viableChange } from './scenario.js';

const folder = mkdtempSync(join(tmpdir(), 'transfer-review-example-'));
function command(...args) {
  const out = execFileSync(process.execPath, ['bin/review.js', ...args], { encoding: 'utf-8' });
  return JSON.parse(out);
}

function local(name, value) {
  const file = join(folder, name);
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return file;
}

try {
  const net = topologyModel();
  const db = join(folder, 'workspace.sqlite');
  const work = local('workspace.json', { topology: net, contracts: promises, operators });
  const first = command('initialize', db, work);
  const proposal = viableChange(net);
  const registered = command('register', db, 'net-operator', local('plan.json', proposal));
  assert.equal(registered.review.allStagesPass, true);
  command('approve', db, 'security-reviewer', proposal.id, registered.review.candidate);
  let topology = net;
  for (const [index, stage] of proposal.stages.entries()) {
    topology = applyStage(topology, stage);
    command('observe', db, 'field-observer', proposal.id, local('observed.json', { step: index + 1, topology }));
  }
  const current = command('status', db, proposal.id);
  assert.equal(current.plan.status, 'completed');
  assert.notEqual(current.current, first.current);
  const inspected = command('inspect', db);
  assert.equal(inspected.report.pass, true);
  assert.equal(inspected.report.counts.checked, 4);
  const verified = command('verify', db);
  assert.equal(verified.passed, true);
  assert.equal(verified.through, 5);
  const period = { from: '2026-12-03T00:00:00.000Z', until: '2026-12-03T02:00:00.000Z' };
  const requirements = local('requirements.json', { requirements: [
    { contract: 'dispatch-to-clinic', sources: ['boundary', 'terminal'], ...period },
    { contract: 'public-separated', sources: ['boundary', 'terminal'], ...period },
    { contract: 'vehicle-to-dispatch', sources: ['boundary', 'terminal'], ...period }
  ] });
  command('require-evidence', db, 'security-reviewer', requirements);
  const observedAt = '2026-12-03T00:30:00.000Z';
  const boundaryEvidence = local('boundary-evidence.json', { snapshot: current.current, ...period, observations: [
    { id: 'edge-car-one', source: 'boundary', from: 'car-one', to: 'dispatch', protocol: 'tcp', port: 443,
      signal: 'forwarded', device: 'radio', rule: 'vehicle-dispatch-renamed', observedAt },
    { id: 'edge-car-two', source: 'boundary', from: 'car-two', to: 'dispatch', protocol: 'tcp', port: 443,
      signal: 'forwarded', device: 'radio', rule: 'vehicle-dispatch-renamed', observedAt },
    { id: 'edge-dispatch', source: 'boundary', from: 'dispatch', to: 'handover', protocol: 'tcp', port: 443,
      signal: 'forwarded', device: 'core', rule: 'clinical-notice', observedAt },
    { id: 'edge-booking', source: 'boundary', from: 'booking', to: 'handover', protocol: 'tcp', port: 443,
      signal: 'blocked', device: 'radio', rule: 'blocked-portal', observedAt }
  ] });
  const submitted = command('submit-evidence', db, 'field-observer', boundaryEvidence);
  assert.equal(submitted.effects.find(item => item.contract === 'public-separated').after, 'confirmed');
  const halfway = command('joint-review', db);
  assert.equal(halfway.contracts.find(item => item.contract === 'vehicle-to-dispatch').status, 'pending');
  const terminalEvidence = local('terminal-evidence.json', { snapshot: current.current, ...period, observations: [
    { id: 'end-car-one', source: 'terminal', from: 'car-one', to: 'dispatch', protocol: 'tcp', port: 443,
      signal: 'delivered', observedAt },
    { id: 'end-car-two', source: 'terminal', from: 'car-two', to: 'dispatch', protocol: 'tcp', port: 443,
      signal: 'delivered', observedAt },
    { id: 'end-dispatch', source: 'terminal', from: 'dispatch', to: 'handover', protocol: 'tcp', port: 443,
      signal: 'delivered', observedAt },
    { id: 'end-booking', source: 'terminal', from: 'booking', to: 'handover', protocol: 'tcp', port: 443,
      signal: 'no-response', observedAt }
  ] });
  const filled = command('submit-evidence', db, 'field-observer', terminalEvidence);
  assert.ok(filled.effects.find(item => item.contract === 'vehicle-to-dispatch')
    .filled.some(item => item.condition === 'terminal-delivered'));
  const joint = command('joint-review', db);
  assert.equal(joint.passed, true);
  assert.ok(joint.contracts.every(item => item.status === 'confirmed'));
  const audited = command('verify', db);
  assert.equal(audited.passed, true);
  console.log(JSON.stringify({ approved: current.plan.id, stages: current.plan.cursor,
    protectedFlows: inspected.report.counts.checked, ledgerEvents: verified.through,
    evidenceContracts: joint.contracts.length }, null, 2));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
