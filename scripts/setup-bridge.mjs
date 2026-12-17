#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, parseOptions, runSetup } from '../src/setup-command.mjs';

const parsed = (() => {
  try {
    return parseOptions(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    console.error('');
    console.error(HELP);
    process.exitCode = 2;
    return null;
  }
})();

if (!parsed) process.exit(2);
if (parsed.help) {
  console.log(HELP);
  process.exit(0);
}

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = await runSetup({
  pluginRoot,
  extensionDir: path.join(pluginRoot, 'extension'),
  showToken: parsed.showToken,
  rotateToken: parsed.rotateToken,
  check: parsed.check,
  json: parsed.json,
  port: parsed.port ?? Number(process.env.HERMES_BROWSER_PORT ?? 8766),
  extensionId: parsed.extensionId ?? process.env.HERMES_BROWSER_EXTENSION_ID,
});
process.exitCode = result.exitCode;