#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import createInterface from 'node:readline/promises';
import { WIZARD_HELP, parseWizardOptions, runSetupWizard } from '../src/setup-wizard.mjs';
import { copyToClipboard } from '../src/setup-browser.mjs';

const parsed = (() => {
  try {
    return parseWizardOptions(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    console.error('');
    console.error(WIZARD_HELP);
    process.exitCode = 2;
    return null;
  }
})();

if (!parsed) process.exit(2);
if (parsed.help) {
  console.log(WIZARD_HELP);
  process.exit(0);
}
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Run hermes-browser-setup in an interactive terminal. For automation or a read-only check, use scripts/setup-bridge.mjs --check/--json.');
  process.exit(2);
}

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = async (question) => (await rl.question(question)).trim();
console.log('Hermes Browser: one-command setup (Chrome/Chromium, extension install prompt, token, pairing).');

try {
  const result = await runSetupWizard({
    pluginRoot,
    extensionDir: path.join(pluginRoot, 'extension'),
    ask,
    copyText: copyToClipboard,
    allowInstall: !parsed.noInstall,
    openOptions: !parsed.noOpen,
    waitForConnection: !parsed.noOpen,
  });
  process.exitCode = result.exitCode;
} finally {
  rl.close();
}