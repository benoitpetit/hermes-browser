import {
  bridgeStatusLabel,
  bridgeWebSocketUrl,
  normalizeBridgePort,
  DEFAULT_BRIDGE_PORT,
} from './helpers.mjs';

const form = document.querySelector('#pairing-form');
const input = document.querySelector('#token');
const portInput = document.querySelector('#bridge-port');
const expectedEndpoint = document.querySelector('#expected-endpoint');
const status = document.querySelector('#status');
const allowSensitiveFields = document.querySelector('#allow-sensitive-fields');
const sensitiveStatus = document.querySelector('#sensitive-status');
const bridgeStatus = document.querySelector('#bridge-status');
const reconnectButton = document.querySelector('#reconnect');

const stored = await chrome.storage.local.get(['bridgeToken', 'bridgePort', 'allowSensitiveFields']);
portInput.value = String(normalizeBridgePort(stored.bridgePort));
expectedEndpoint.textContent = bridgeWebSocketUrl(portInput.value);
if (typeof stored.bridgeToken === 'string' && /^[a-f0-9]{64}$/.test(stored.bridgeToken)) {
  input.value = stored.bridgeToken;
  status.textContent = 'This extension is paired with the local bridge.';
}
allowSensitiveFields.checked = stored.allowSensitiveFields === true;

async function refreshBridgeStatus() {
  const response = await chrome.runtime.sendMessage({ type: 'hermes-browser-status' }).catch(() => null);
  if (!response) {
    bridgeStatus.textContent = 'Bridge status unavailable. Reload the extension or check that the service worker is running.';
    reconnectButton.disabled = true;
    return;
  }
  bridgeStatus.textContent = bridgeStatusLabel(response);
  reconnectButton.disabled = !response.paired;
}

reconnectButton.addEventListener('click', async () => {
  reconnectButton.disabled = true;
  await chrome.runtime.sendMessage({ type: 'hermes-browser-reconnect' }).catch(() => {});
  await refreshBridgeStatus();
});

void refreshBridgeStatus();
setInterval(refreshBridgeStatus, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refreshBridgeStatus();
});

allowSensitiveFields.addEventListener('change', async () => {
  await chrome.storage.local.set({ allowSensitiveFields: allowSensitiveFields.checked });
  sensitiveStatus.textContent = allowSensitiveFields.checked
    ? 'Sensitive field entry is enabled for this Chrome profile.'
    : 'Sensitive field entry is disabled.';
});

portInput.addEventListener('change', async () => {
  const port = Number(portInput.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    status.textContent = 'Bridge port must be an integer between 1 and 65535.';
    portInput.value = String(DEFAULT_BRIDGE_PORT);
    return;
  }
  await chrome.storage.local.set({ bridgePort: port });
  expectedEndpoint.textContent = bridgeWebSocketUrl(port);
  await chrome.runtime.sendMessage({ type: 'hermes-browser-token-updated' }).catch(() => {});
  void refreshBridgeStatus();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = input.value.trim();
  const port = Number(portInput.value);
  if (!/^[a-f0-9]{64}$/.test(token)) {
    status.textContent = 'Enter the 64-character lowercase hexadecimal token.';
    return;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    status.textContent = 'Bridge port must be an integer between 1 and 65535.';
    return;
  }
  await chrome.storage.local.set({ bridgeToken: token, bridgePort: port });
  expectedEndpoint.textContent = bridgeWebSocketUrl(port);
  await chrome.runtime.sendMessage({ type: 'hermes-browser-token-updated' }).catch(() => {});
  status.textContent = 'Pairing saved. The bridge connection is restarting.';
  void refreshBridgeStatus();
});
