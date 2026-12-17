import { loadOrCreatePairingToken, resolvePairingTokenPath } from '../src/bridge-auth.mjs';

const showToken = process.argv.includes('--show-token');
const token = loadOrCreatePairingToken();

if (showToken) {
  process.stdout.write(`${token}\n`);
} else {
  const tokenPath = resolvePairingTokenPath();
  if (tokenPath) console.log(`Pairing token stored at ${tokenPath} (mode 0600). Use --show-token to display it.`);
  else console.log('Pairing token validated via HERMES_BROWSER_TOKEN. Use --show-token to display it.');
}
