import test from 'node:test';
import assert from 'node:assert/strict';

import { WINDOWS_LIVE_SKIP_PREFIX } from '../scripts/capability-suites.mjs';
import { skipWindowsLiveTransport } from './platform-boundary.mjs';

test('CI-03 Windows live skip helper emits only the ratified explicit boundary', () => {
  const reasons = [];
  const context = { skip: (reason) => reasons.push(reason) };
  assert.equal(skipWindowsLiveTransport(context, 'win32'), true, 'win32');
  assert.equal(reasons.length, 1, 'win32');
  assert.ok(reasons[0].startsWith(WINDOWS_LIVE_SKIP_PREFIX), 'win32');
  assert.match(reasons[0], /core policy mocks still run/, 'win32');

  assert.equal(skipWindowsLiveTransport(context, 'linux'), false, 'linux');
  assert.equal(skipWindowsLiveTransport(context, 'darwin'), false, 'macOS');
  assert.equal(reasons.length, 1, 'non-Windows platforms must not skip');
});
