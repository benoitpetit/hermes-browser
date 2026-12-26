#!/usr/bin/env node
// Synthetic Chrome for composition-root tests.
//
// When executed directly (shebang), this file behaves like a Chrome binary
// that speaks the DevTools remote-debugging-pipe protocol: it reads
// null-terminated CDP JSON frames from fd 3 and writes null-terminated
// responses to fd 4. That lets tests exercise the REAL launchChrome pipe
// transport, the REAL authenticating CdpBroker (ephemeral loopback HTTP +
// WebSocket with per-launch credential), BrowserLauncher, and the pairing
// flow — without launching a real Chrome and without touching any real
// profile, credential, or state.
//
// When imported, it only exports installFakeChrome() so test files can place
// an executable copy inside their synthetic isolation root.
//
// Behavior knobs (all synthetic, set through the child env):
//   FAKE_CHROME_RECORD_ARGV=<file>     record argv (one arg per line)
//   FAKE_CHROME_RECORD_METHODS=<file>  record handled CDP methods (JSON lines)
//   FAKE_CHROME_RECORD_PID=<file>      record the synthetic browser PID
//   FAKE_CHROME_RECORD_CREDENTIAL=<file> copy the synthetic per-launch credential
//   FAKE_CHROME_START_DELAY_MS=<ms>    block before serving CDP (pre-ready probe)
//   FAKE_CHROME_EXIT_IMMEDIATELY=1     exit before serving CDP (failure probe)
//   FAKE_CHROME_EXIT_CODE=<n>          exit code for the failure probe
//   FAKE_CHROME_NO_EXTENSION=1         targets report chrome-error:// (extension not loaded)
//   FAKE_CHROME_NO_PAIRING_FORM=1      options page readiness evaluates false
//
// This file intentionally does NOT match *.test.mjs, so the unit test runner
// never executes it as a suite.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Copy this script into `directory` as an executable fake Chrome binary. */
export function installFakeChrome(directory, { name = 'fake-chrome' } = {}) {
  const target = path.join(directory, name);
  fs.copyFileSync(fileURLToPath(import.meta.url), target);
  fs.chmodSync(target, 0o755);
  return target;
}

function main() {
  const env = process.env;
  if (env.FAKE_CHROME_RECORD_ARGV) {
    fs.writeFileSync(env.FAKE_CHROME_RECORD_ARGV, process.argv.slice(2).join('\n'));
  }
  if (env.FAKE_CHROME_RECORD_PID) {
    fs.writeFileSync(env.FAKE_CHROME_RECORD_PID, String(process.pid));
  }
  if (env.FAKE_CHROME_RECORD_CREDENTIAL) {
    const profileArg = process.argv.slice(2).find((arg) => arg.startsWith('--user-data-dir='));
    const profile = profileArg?.slice('--user-data-dir='.length);
    const entry = profile ? fs.readdirSync(profile).find((name) => name.startsWith('.hermes-cdp-') && name.endsWith('.token')) : null;
    if (!profile || !entry) throw new Error('fake Chrome could not find its synthetic launch credential');
    fs.writeFileSync(env.FAKE_CHROME_RECORD_CREDENTIAL, fs.readFileSync(path.join(profile, entry)), { mode: 0o600 });
  }
  if (env.FAKE_CHROME_START_DELAY_MS) {
    const delayMs = Number(env.FAKE_CHROME_START_DELAY_MS);
    if (!Number.isInteger(delayMs) || delayMs <= 0) throw new Error('invalid fake Chrome start delay');
    // Atomics.wait gives the parent a deterministic pre-ready window. No
    // signal handler is installed, so normal OS termination still applies.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  }
  if (env.FAKE_CHROME_EXIT_IMMEDIATELY) {
    process.exit(Number(env.FAKE_CHROME_EXIT_CODE ?? 3));
  }

  const recordMethod = (entry) => {
    if (!env.FAKE_CHROME_RECORD_METHODS) return;
    try { fs.appendFileSync(env.FAKE_CHROME_RECORD_METHODS, `${JSON.stringify(entry)}\n`); } catch {}
  };

  const targets = new Map();
  let nextTarget = 1;
  let nextSession = 1;

  const send = (message) => {
    fs.writeSync(4, `${JSON.stringify(message)}\0`);
  };

  const evaluate = (expression) => {
    if (env.FAKE_CHROME_NO_PAIRING_FORM && expression.includes("getElementById('token')")) {
      return { result: { type: 'boolean', value: false } };
    }
    if (expression.includes('bridge-status')) {
      // pairExtension reads the options page state; report a connected bridge.
      return {
        result: {
          type: 'object',
          value: { status: 'Pairing saved.', bridge: 'Connected', reconnectDisabled: true },
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  };

  const handle = (message) => {
    const { id, method, params = {}, sessionId } = message;
    if (typeof id !== 'number' || typeof method !== 'string') return;
    recordMethod({ method, url: typeof params.url === 'string' ? params.url : undefined });
    const respond = (result) => send({ id, ...(sessionId ? { sessionId } : {}), result });
    switch (method) {
      case 'Browser.getVersion':
        respond({
          Browser: 'FakeChrome/120.0.0.0',
          'Protocol-Version': '1.3',
          'User-Agent': 'FakeChrome/120.0.0.0',
          'V8-Version': '12.0.0.0',
          'WebKit-Version': '537.36',
        });
        break;
      case 'Target.createTarget': {
        const targetId = `fake-target-${nextTarget++}`;
        const url = env.FAKE_CHROME_NO_EXTENSION
          ? 'chrome-error://chromewebdata/'
          : String(params.url ?? 'about:blank');
        targets.set(targetId, { targetId, type: 'page', title: '', url, attached: false });
        respond({ targetId });
        break;
      }
      case 'Target.getTargets':
        respond({ targetInfos: [...targets.values()] });
        break;
      case 'Target.closeTarget':
        targets.delete(params.targetId);
        respond({});
        break;
      case 'Target.activateTarget':
        respond({});
        break;
      case 'Target.attachToTarget':
        respond({ sessionId: `fake-session-${nextSession++}` });
        break;
      case 'Target.detachFromTarget':
        respond({});
        break;
      case 'Runtime.evaluate':
        respond(evaluate(String(params.expression ?? '')));
        break;
      default:
        respond({});
    }
  };

  // Blocking frame loop: the fake is single-purpose, so a synchronous read
  // loop over fd 3 keeps the code simple and keeps the process alive.
  const chunk = Buffer.alloc(256 * 1024);
  let pending = Buffer.alloc(0);
  while (true) {
    let read;
    try {
      read = fs.readSync(3, chunk, 0, chunk.length, null);
    } catch {
      break;
    }
    if (read === 0) break;
    const bytes = Buffer.from(chunk.subarray(0, read));
    pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
    let end;
    while ((end = pending.indexOf(0)) !== -1) {
      const frame = pending.subarray(0, end).toString('utf8');
      pending = pending.subarray(end + 1);
      if (!frame) continue;
      let message;
      try {
        message = JSON.parse(frame);
      } catch {
        continue;
      }
      try {
        handle(message);
      } catch {
        // Keep serving subsequent frames even if one message fails.
      }
    }
  }
  process.exit(0);
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  main();
}
