#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchChrome, pairExtension, parseLaunchArgs } from './chrome-launch.mjs';

const usage = [
  'Usage: node scripts/launch-chrome.mjs [options]',
  '',
  'Launch Chrome with the Hermes Browser extension and a dedicated profile.',
  '',
  'Options:',
  '  --url <url>              Initial URL (default: about:blank)',
  '  --headless               Use --headless=new',
  '  --profile <dir>          Profile directory (default: temporary profile)',
  '  --extension <dir>        Extension directory (default: repository extension)',
  '  --debug-port <port>      Chrome DevTools port (default: 9222)',
  '  --timeout <ms>           DevTools readiness timeout (default: 20000)',
  '  --json                   Print a JSON status line after readiness',
  '  --pair-token-file <path> Pair the extension with the bridge using this token file',
  '  --help                   Show this help',
  '',
  'The process stays alive to own Chrome. Stop it with SIGINT/SIGTERM; it cleans up a temporary profile.',
].join('\n');

const parsed = parseLaunchArgs(process.argv.slice(2));
if (parsed.help) {
  console.log(usage);
  process.exit(0);
}

const temp = parsed.profile ? null : await mkdtemp(path.join(tmpdir(), 'hermes-launch-chrome-'));
const profile = parsed.profile ?? path.join(temp, 'profile');
let launched;

try {
  launched = await launchChrome({
    profile,
    extension: parsed.extension,
    debugPort: parsed.debugPort,
    headless: parsed.headless,
    url: parsed.url,
    timeoutMs: parsed.timeoutMs,
  });
  await launched.waitForDevTools();

  let paired = false;
  if (parsed.pairTokenFile) {
    const token = readFileSync(parsed.pairTokenFile, 'utf8').trim();
    await pairExtension({
      debugPort: parsed.debugPort,
      token,
      timeoutMs: Math.max(parsed.timeoutMs, 30000),
    });
    paired = true;
  }

  if (parsed.json) {
    console.log(JSON.stringify({
      status: 'ready',
      pid: launched.child.pid,
      profile,
      extension: parsed.extension,
      debugPort: parsed.debugPort,
      url: parsed.url,
      headless: parsed.headless,
      paired,
    }));
  } else {
    console.log(`Chrome launched: pid ${launched.child.pid}, profile ${profile}, debug port ${parsed.debugPort}, ${parsed.headless ? 'headless' : 'headful'}${paired ? ', paired' : ''}`);
  }

  const cleanup = async () => {
    await launched.stop();
    if (temp) await rm(temp, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  await new Promise(() => {});
} catch (error) {
  console.error(`FAIL ${error.message}`);
  if (launched) await launched.stop();
  if (temp) await rm(temp, { recursive: true, force: true });
  process.exitCode = 1;
}