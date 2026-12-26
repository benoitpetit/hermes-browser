import test from 'node:test';
import { WINDOWS_LIVE_SKIP_PREFIX } from '../scripts/capability-suites.mjs';

/**
 * Register a real POSIX integration only on POSIX hosts. This is deliberately
 * not a skip: Windows neither counts it as a pass nor hides a portable policy
 * test. Mixed tests must be split so their portable half still runs everywhere.
 */
export function testPosix(name, options, fn) {
  if (process.platform === 'win32') return undefined;
  if (typeof options === 'function') return test(name, options);
  return test(name, options, fn);
}

/** Skip only real Windows live/pipe transport evidence, never pure policy mocks. */
export function skipWindowsLiveTransport(t, platform = process.platform) {
  if (platform !== 'win32') return false;
  t.skip(`${WINDOWS_LIVE_SKIP_PREFIX} real remote-debugging-pipe/fd3/fd4 transport and detached POSIX process groups are unsupported on Windows; core policy mocks still run.`);
  return true;
}
