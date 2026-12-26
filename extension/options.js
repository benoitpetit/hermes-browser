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

// LOCAL SEC-13 token surface: options is a write-only pairing form. Saved
// tokens are not read back into this page, and there is no reveal, clipboard,
// or logging path. The only retained copy is the extension's protected storage;
// an explicit reveal feature is intentionally not offered.
function clearTokenInput() {
  input.value = '';
  input.defaultValue = '';
  input.setAttribute('value', '');
}

clearTokenInput();
input.autocomplete = 'off';
status.textContent = 'Pairing tokens are write-only here and are never displayed. Paste a token only when pairing or replacing a pairing.';

// Do not read bridgeToken into the options page. In particular, do not restore
// it into input.value after a reload: password inputs and DOM snapshots would
// otherwise retain a live credential. Bridge pairing state comes from the
// worker's status response instead.
const stored = await chrome.storage.local.get(['bridgePort', 'allowSensitiveFields']);
portInput.value = String(normalizeBridgePort(stored.bridgePort));
expectedEndpoint.textContent = bridgeWebSocketUrl(portInput.value);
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
  if (document.visibilityState === 'hidden') clearTokenInput();
  else void refreshBridgeStatus();
});
window.addEventListener('pagehide', clearTokenInput);
window.addEventListener('error', clearTokenInput);
window.addEventListener('unhandledrejection', clearTokenInput);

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
  try {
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
    status.textContent = 'Pairing saved. The form token was cleared; the bridge connection is restarting.';
    void refreshBridgeStatus();
  } catch {
    // Do not include exception text: storage/browser errors can echo values.
    status.textContent = 'Pairing could not be saved. The form token was cleared; no error details were logged.';
  } finally {
    clearTokenInput();
  }
});
