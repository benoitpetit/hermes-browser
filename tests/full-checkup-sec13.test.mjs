import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as checkup from '../scripts/full-checkup.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const securityReport = (detail) => ({
  ok: false,
  checks: [{ name: 'security scan', ok: false, detail }],
});

const decision = (report) => {
  assert.equal(typeof checkup.evaluatePluginValidationReport, 'function');
  return checkup.evaluatePluginValidationReport(report, { sourceRoot: root });
};

test('SEC-13 full-checkup reused scanner identity gives the same decision after line movement', () => {
  const original = decision(securityReport('dangerous: read_secrets_file (vendor/axe-core.min.js:12), setuid_setgid (.github/workflows/test.yml:56)'));
  const moved = decision(securityReport('dangerous: read_secrets_file (vendor/axe-core.min.js:999), setuid_setgid (.github/workflows/test.yml:1)'));
  const project = (value) => ({
    allowCheckup: value.allowCheckup,
    reviewedCautions: value.reviewedCautions,
    findings: value.findings,
    unreviewed: value.unreviewed,
  });
  assert.deepEqual(project(moved), project(original));
  assert.equal(moved.allowCheckup, true);
  assert.equal(moved.reviewedCautions, true);
});

test('SEC-13 full-checkup blocks a different scanner identity and accepts a clean report', () => {
  const different = decision(securityReport('dangerous: execute_command (scripts/full-checkup.mjs:1)'));
  assert.equal(different.allowCheckup, false);
  assert.equal(different.reviewedCautions, false);
  assert.ok(different.unreviewed.length > 0);

  const clean = decision({ ok: true, checks: [{ name: 'security scan', ok: true, detail: '' }] });
  assert.equal(clean.allowCheckup, true);
  assert.equal(clean.reviewedCautions, false);
});

test('SEC-13 full-checkup yolo is absent by default and requires the explicit administrative gate', () => {
  assert.equal(typeof checkup.buildHermesChatArgs, 'function');
  const normal = checkup.buildHermesChatArgs('synthetic prompt', { maxTurns: 3 });
  assert.equal(normal.includes('--yolo'), false);
  assert.equal(checkup.buildHermesChatArgs('synthetic prompt', { allowYolo: 'true' }).includes('--yolo'), false);
  assert.deepEqual(normal.slice(0, 3), ['chat', '-q', 'synthetic prompt']);
  const gated = checkup.buildHermesChatArgs('synthetic prompt', { maxTurns: 10, allowYolo: true });
  assert.equal(gated.includes('--yolo'), true);
  assert.equal(gated.at(-1), '10');
});
