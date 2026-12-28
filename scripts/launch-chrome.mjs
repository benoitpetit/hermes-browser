#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { BrowserLauncher } from '../src/launcher.mjs';
import { evaluateShutdownStop, readLauncherShutdownState, reportShutdownStop } from '../src/launcher-shutdown.mjs';
import { resolveResourceRoots } from '../src/resource-roots.mjs';
import {
  DEFAULT_EXTENSION_ID,
  pairExtension,
  parseLaunchArgs,
  resolveChromePath,
} from './chrome-launch.mjs';
import { verifyBrokerProof } from './ci-chrome.mjs';

const usage = [
  'Usage: node scripts/launch-chrome.mjs [options]',
  '',
  'Launch Chrome with the Hermes Browser extension and a dedicated profile.',
  'Chrome is driven through an ephemeral loopback remote-debugging-pipe broker',
  'with a per-launch credential; fixed DevTools ports are not supported.',
  '',
  'Options:',
  '  --url <url>              Initial URL (default: about:blank)',
  '  --headless               Use --headless=new',
  '  --profile <dir>          Profile directory (default: temporary profile)',
  '  --extension <dir>        Extension directory (default: repository extension)',
  '  --timeout <ms>           DevTools readiness timeout (default: 20000)',
  '  --json                   Print a JSON status line after readiness',
  '  --pair-token-file <path> Pair the extension with the bridge using this token file',
  '  --help                   Show this help',
  '',
  'The process stays alive to own Chrome and exits nonzero if Chrome is lost. Stop it with SIGINT/SIGTERM; it cleans up a temporary profile.',
].join('\n');

let cleanupPromise = null;
let unexpectedExitReason = null;
function fail(message) {
  // A signal received during startup owns the exit path. Do not replace its
  // orderly cleanup/exit 0 with a secondary startup-error exit 1.
  if (cleanupPromise) return;
  console.error(`FAIL ${message}`);
  process.exit(1);
}

// One exit path owns cleanup for signals and for Chrome/broker loss after
// readiness. An unexpected loss is never reported as a clean stop, and the
// fixed message carries no paths, PIDs, credentials, or endpoints.
function finalizeStandalone() {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      const statusBefore = readLauncherShutdownState(launcher);
      const stopResult = await launcher.stop().then(
        (result) => result,
        (error) => ({ running: true, stopped: false, error }),
      );
      const statusAfter = readLauncherShutdownState(launcher);
      if (unexpectedExitReason !== null) {
        console.error('FAIL Chrome exited unexpectedly after launch.');
        process.exit(1);
      }
      const evaluation = evaluateShutdownStop({ stopResult, statusBefore, statusAfter, livePids: [] });
      // Never turn stopped:false after a launch, or a stop error, into a
      // false-success exit. The reporter emits fixed reason identifiers only.
      process.exit(reportShutdownStop(evaluation));
    })();
  }
  return cleanupPromise;
}

function handleUnexpectedExit() {
  unexpectedExitReason = 'lost';
  void finalizeStandalone();
}

let parsed;
try {
  parsed = parseLaunchArgs(process.argv.slice(2), {
    // Resource lookup comes from the module root, never the caller's cwd.
    extension: resolveResourceRoots().extensionDir,
  });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
if (parsed.help) {
  console.log(usage);
  process.exit(0);
}

const extensionId = process.env.HERMES_BROWSER_EXTENSION_ID ?? DEFAULT_EXTENSION_ID;
if (!/^[a-p]{32}$/.test(extensionId)) {
  fail('HERMES_BROWSER_EXTENSION_ID must be a valid Chrome extension ID.');
}

let token = null;
if (parsed.pairTokenFile) {
  try {
    token = readFileSync(parsed.pairTokenFile, 'utf8').trim();
  } catch (error) {
    fail(`could not read the pairing token file (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!/^[a-f0-9]{64}$/.test(token)) {
    fail('the pairing token must be 64 lowercase hexadecimal characters');
  }
}

const launcher = new BrowserLauncher({
  extensionDir: parsed.extension,
  extensionId,
  token: token,
  chromePath: resolveChromePath(),
  startTimeoutMs: 90000,
  onUnexpectedExit: handleUnexpectedExit,
});

let terminationSignals = 0;
// Arm cleanup before start/readiness can emit output. BrowserLauncher.stop()
// deliberately aborts active start requests, so a signal in any phase cannot
// leave a child, broker credential, or temporary profile behind. A second
// termination signal is an explicit operator override: it forces exit(1)
// with a fixed secret-free line instead of waiting on a bounded cleanup that
// may be stuck in a non-cooperative launcher or process.
const cleanup = () => {
  terminationSignals += 1;
  if (terminationSignals >= 2) {
    try {
      process.stderr.write('FAIL second termination signal received; forcing exit.\n');
    } catch {
      // The nonzero exit is still the explicit operator-requested outcome.
    }
    process.exit(1);
  }
  void finalizeStandalone();
};
process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);

try {
  const status = await launcher.start({
    profile: parsed.profile ?? undefined,
    headless: parsed.headless,
    url: parsed.url,
    timeoutMs: parsed.timeoutMs,
    // Pairing is driven explicitly below so the public broker proof is
    // verified before the per-launch credential is presented for pairing.
    pair: false,
  });
  let paired = false;
  if (token !== null) {
    const remote = launcher.getRemoteConfig();
    if (!remote?.endpoint || !remote?.credential) {
      throw new Error('launcher did not expose an ephemeral broker config for pairing');
    }
    await verifyBrokerProof(remote.endpoint);
    await pairExtension({
      endpoint: remote.endpoint,
      credential: remote.credential,
      extensionId,
      token,
      timeoutMs: Math.max(parsed.timeoutMs, 30000),
    });
    paired = true;
  }
  const ready = { ...status, paired };
  // status() is secret-free by construction. Never print getRemoteConfig():
  // it carries the per-launch CDP credential.
  if (parsed.json) {
    console.log(JSON.stringify({ status: 'ready', ...ready }));
  } else {
    console.log(`Chrome launched: pid ${ready.pid}, profile ${ready.profile}, broker ${ready.endpoint}, ${ready.headless ? 'headless' : 'headful'}${ready.paired ? ', paired' : ''}`);
  }
} catch (error) {
  await launcher.stop().catch(() => {});
  fail(error instanceof Error ? error.message : String(error));
}

await new Promise(() => {});
