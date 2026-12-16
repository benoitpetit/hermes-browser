import { bridgeStatusLabel } from './helpers.mjs';

const form = document.querySelector('#pairing-form');
const input = document.querySelector('#token');
const status = document.querySelector('#status');
const allowSensitiveFields = document.querySelector('#allow-sensitive-fields');
const sensitiveStatus = document.querySelector('#sensitive-status');
const bridgeStatus = document.querySelector('#bridge-status');
const reconnectButton = document.querySelector('#reconnect');

const stored = await chrome.storage.local.get(['bridgeToken', 'allowSensitiveFields']);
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

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = input.value.trim();
  if (!/^[a-f0-9]{64}$/.test(token)) {
    status.textContent = 'Enter the 64-character lowercase hexadecimal token.';
    return;
  }
  await chrome.storage.local.set({ bridgeToken: token });
  await chrome.runtime.sendMessage({ type: 'hermes-browser-token-updated' }).catch(() => {});
  status.textContent = 'Pairing saved. The bridge connection is restarting.';
  void refreshBridgeStatus();
});
