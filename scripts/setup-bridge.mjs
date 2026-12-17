import net from 'node:net';
import path from 'node:path';
import {
  isPairingTokenConfigured,
  loadOrCreatePairingToken,
  resolvePairingTokenPath,
} from '../src/bridge-auth.mjs';
import { DEFAULT_EXTENSION_ID, detectLocalExtensionInstall } from '../src/setup-status.mjs';

const showToken = process.argv.includes('--show-token');
const extensionId = process.env.HERMES_BROWSER_EXTENSION_ID ?? DEFAULT_EXTENSION_ID;
const extensionDir = path.resolve(process.cwd(), 'extension');
const port = Number(process.env.HERMES_BROWSER_PORT ?? 8766);
const tokenConfigured = isPairingTokenConfigured();
const token = loadOrCreatePairingToken();
const tokenPath = resolvePairingTokenPath();
const extension = detectLocalExtensionInstall({ extensionId, extensionDir });

const bridgeListening = await new Promise((resolve) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const finish = (value) => {
    socket.destroy();
    resolve(value);
  };
  socket.setTimeout(700);
  socket.once('connect', () => finish(true));
  socket.once('error', () => finish(false));
  socket.once('timeout', () => finish(false));
});

console.log('Hermes Browser setup');
console.log(`Bridge server: ${bridgeListening ? 'listening' : 'not listening'} on 127.0.0.1:${port}`);
console.log(`Extension registration: ${extension.detected ? 'found' : 'not found'} in scanned browser profiles`);
for (const profile of extension.profiles) {
  console.log(`  - ${profile.profile}${profile.path ? ` -> ${profile.path}` : ''}`);
}
if (showToken) {
  console.log(`Pairing token: ${token}`);
} else {
  console.log(`Pairing token: stored at ${tokenPath ?? 'environment'} (mode 0600). Use --show-token to display it.`);
}
console.log(`Token source: ${process.env.HERMES_BROWSER_TOKEN ? 'HERMES_BROWSER_TOKEN' : tokenPath ?? 'unknown'}`);
console.log('');
if (!bridgeListening) {
  console.log('Start Hermes or the hermes-browser MCP server so the bridge listens on 127.0.0.1:8766.');
}
if (!extension.detected) {
  console.log(`The extension was not detected. Load the unpacked extension from ${extensionDir} in chrome://extensions (Developer mode → Load unpacked), enable its site access, then pair it.`);
} else {
  console.log('The extension appears registered. If it is not connected, enable or reload it in chrome://extensions and confirm the bridge is running.');
}
console.log('Then ask Hermes to run browser_setup/browser_status (or call browser_status) to verify the connection.');
if (!tokenConfigured) console.log('No token existed before this run; a new token was generated and stored. Use --show-token to display it.');