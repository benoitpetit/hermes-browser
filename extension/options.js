const form = document.querySelector('#pairing-form');
const input = document.querySelector('#token');
const status = document.querySelector('#status');
const allowSensitiveFields = document.querySelector('#allow-sensitive-fields');
const sensitiveStatus = document.querySelector('#sensitive-status');

const stored = await chrome.storage.local.get(['bridgeToken', 'allowSensitiveFields']);
if (typeof stored.bridgeToken === 'string' && /^[a-f0-9]{64}$/.test(stored.bridgeToken)) {
  input.value = stored.bridgeToken;
  status.textContent = 'This extension is paired with the local bridge.';
}
allowSensitiveFields.checked = stored.allowSensitiveFields === true;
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
});
