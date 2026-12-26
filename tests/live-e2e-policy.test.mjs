import test from 'node:test';
import assert from 'node:assert/strict';

import { assertLiveCallConfirmed } from '../scripts/live-e2e-policy.mjs';

const permission = {
  origin: 'https://example.test',
  permission: 'geolocation',
  setting: 'grant',
};

test('live SEC-13 entry point enforces real, dry-run, and read-only calls', async () => {
  await assert.rejects(
    () => assertLiveCallConfirmed('browser_set_permission', permission),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.deepEqual(
    await assertLiveCallConfirmed('browser_set_permission', { ...permission, confirm: true }),
    { confirm_required: true, confirmed: true, dry_run: false },
  );
  assert.deepEqual(
    await assertLiveCallConfirmed('browser_set_permission', { ...permission, dry_run: true }),
    { confirm_required: true, confirmed: false, dry_run: true },
  );
  assert.deepEqual(
    await assertLiveCallConfirmed('browser_launch', { action: 'status' }),
    { confirm_required: false, confirmed: false, dry_run: false },
  );
});

test('live visual-diff policy uses the actual baseline state and fails closed', async () => {
  const baselinePath = '/synthetic/live-policy/baseline.png';
  const statCalls = [];
  const statExisting = async (candidate) => {
    statCalls.push(candidate);
    return { isFile: () => true };
  };
  assert.deepEqual(
    await assertLiveCallConfirmed('browser_visual_diff', { baseline_path: baselinePath }, { statImpl: statExisting }),
    { confirm_required: false, confirmed: false, dry_run: false },
  );
  assert.deepEqual(statCalls, [baselinePath]);

  const statMissing = async () => { throw new Error('synthetic ENOENT'); };
  await assert.rejects(
    () => assertLiveCallConfirmed('browser_visual_diff', { baseline_path: baselinePath }, { statImpl: statMissing }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.deepEqual(
    await assertLiveCallConfirmed(
      'browser_visual_diff',
      { baseline_path: baselinePath, dry_run: true },
      { statImpl: statMissing },
    ),
    { confirm_required: true, confirmed: false, dry_run: true },
  );

  let writeStatCalls = 0;
  const statMustNotRun = async () => {
    writeStatCalls += 1;
    return { isFile: () => true };
  };
  await assert.rejects(
    () => assertLiveCallConfirmed(
      'browser_visual_diff',
      { baseline_path: baselinePath, update_baseline: true },
      { statImpl: statMustNotRun },
    ),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(writeStatCalls, 0, 'an explicit baseline write must not depend on a pre-write stat');
});
