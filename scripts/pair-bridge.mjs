import { loadOrCreatePairingToken } from '../src/bridge-auth.mjs';

process.stdout.write(`${loadOrCreatePairingToken()}\n`);
