import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { registerIsolation } from './test-isolation.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const optionsUrl = pathToFileURL(path.join(root, 'extension/options.js')).href;
const STORED_CANARY = 'ab'.repeat(32);
const SUBMIT_CANARY = 'cd'.repeat(32);
const INVALID_CANARY = 'ef'.repeat(32);
const HIDDEN_CANARY = '12'.repeat(32);
const ERROR_CANARY = '34'.repeat(32);

class SyntheticElement {
  constructor(name) {
    this.name = name;
    this.value = '';
    this.defaultValue = '';
    this.textContent = '';
    this.checked = false;
    this.disabled = false;
    this.attributes = {};
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  async emit(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      await listener({ preventDefault() {}, ...event });
    }
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
}

async function loadOptions(t, { storedToken = STORED_CANARY } = {}) {
  registerIsolation(t, { prefix: 'sec13-options-' });
  const names = ['pairing-form', 'token', 'bridge-port', 'expected-endpoint', 'status', 'allow-sensitive-fields', 'sensitive-status', 'bridge-status', 'reconnect'];
  const elements = Object.fromEntries(names.map((name) => [name, new SyntheticElement(name)]));
  const documentListeners = new Map();
  const windowListeners = new Map();
  const document = {
    visibilityState: 'visible',
    querySelector(selector) {
      return elements[selector.slice(1)] ?? null;
    },
    addEventListener(type, listener) {
      const listeners = documentListeners.get(type) ?? [];
      listeners.push(listener);
      documentListeners.set(type, listeners);
    },
    async emit(type) {
      for (const listener of documentListeners.get(type) ?? []) await listener();
    },
    execCommand() {
      clipboardCalls.push('execCommand');
      return true;
    },
  };
  const window = {
    addEventListener(type, listener) {
      const listeners = windowListeners.get(type) ?? [];
      listeners.push(listener);
      windowListeners.set(type, listeners);
    },
    async emit(type) {
      for (const listener of windowListeners.get(type) ?? []) await listener();
    },
  };
  const getCalls = [];
  const setCalls = [];
  const messages = [];
  const clipboardCalls = [];
  const logs = [];
  const storage = { bridgeToken: storedToken, bridgePort: 8766, allowSensitiveFields: false };
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          getCalls.push(keys);
          // Deliberately return the canary even if the caller did not request it:
          // options must not copy it into the DOM merely because storage returned it.
          return { ...storage };
        },
        async set(values) {
          setCalls.push(values);
          Object.assign(storage, values);
        },
      },
    },
    runtime: {
      async sendMessage(message) {
        messages.push(message);
        if (message.type === 'hermes-browser-status') return { online: true, paired: true };
        return { ok: true };
      },
    },
  };
  const navigator = {
    clipboard: {
      async writeText() {
        clipboardCalls.push('writeText');
      },
    },
  };

  const globals = { document, window, chrome, navigator, setInterval: () => 1 };
  const descriptors = new Map();
  for (const [name, value] of Object.entries(globals)) {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const consoleDescriptors = new Map();
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    consoleDescriptors.set(name, console[name]);
    console[name] = (...args) => logs.push(args.map(String).join(' '));
  }
  t.after(() => {
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    for (const [name, value] of consoleDescriptors) console[name] = value;
  });

  const instance = `${optionsUrl}?sec13=${encodeURIComponent(t.name)}`;
  await import(instance);
  await new Promise((resolve) => setImmediate(resolve));
  const domText = () => Object.values(elements).map((element) => [
    element.value,
    element.defaultValue,
    element.textContent,
    JSON.stringify(element.attributes),
  ].join('\n')).join('\n');
  return {
    elements,
    document,
    window,
    storage,
    getCalls,
    setCalls,
    messages,
    clipboardCalls,
    logs,
    domText,
    async submit() {
      await elements['pairing-form'].emit('submit');
    },
  };
}

function assertCanaryAbsent(harness, canary) {
  assert.equal(harness.domText().includes(canary), false, 'token canary remained in options DOM');
  assert.equal(harness.logs.join('\n').includes(canary), false, 'token canary reached logs');
  assert.equal(JSON.stringify(harness.messages).includes(canary), false, 'token canary reached runtime messages');
  assert.deepEqual(harness.clipboardCalls, [], 'token canary reached clipboard APIs');
}

test('SEC-13 saved token is write-only and is never repopulated into options DOM', async (t) => {
  const h = await loadOptions(t);
  assert.equal(h.getCalls.flat().includes('bridgeToken'), false, 'options read the saved token into its page context');
  assert.equal(h.elements.token.value, '');
  assert.equal(h.elements.token.defaultValue, '');
  assert.match(h.elements.status.textContent, /write-only|never (?:displayed|shown)|not displayed/i);
  assertCanaryAbsent(h, STORED_CANARY);
});

test('SEC-13 submit, validation failure, and page hide clear synthetic token canaries', async (t) => {
  const h = await loadOptions(t, { storedToken: null });
  h.elements.token.value = SUBMIT_CANARY;
  h.elements['bridge-port'].value = '8766';
  await h.submit();
  assert.equal(h.storage.bridgeToken, SUBMIT_CANARY, 'pairing storage is the intended retained surface');
  assert.equal(h.elements.token.value, '', 'submitted token remained in the input');
  assertCanaryAbsent(h, SUBMIT_CANARY);

  const setsBeforeInvalid = h.setCalls.length;
  h.elements.token.value = INVALID_CANARY;
  h.elements['bridge-port'].value = '70000';
  await h.submit();
  assert.equal(h.elements.token.value, '', 'invalid-submit token remained in the input');
  assert.equal(h.setCalls.length, setsBeforeInvalid, 'invalid port must not save the token');
  assertCanaryAbsent(h, INVALID_CANARY);

  h.elements.token.value = HIDDEN_CANARY;
  h.document.visibilityState = 'hidden';
  await h.document.emit('visibilitychange');
  assert.equal(h.elements.token.value, '', 'hidden options page retained an unsubmitted token');
  assertCanaryAbsent(h, HIDDEN_CANARY);
});

test('SEC-13 window errors clear transient options token material', async (t) => {
  const h = await loadOptions(t, { storedToken: null });
  h.elements.token.value = ERROR_CANARY;
  await h.window.emit('error');
  assert.equal(h.elements.token.value, '');
  assertCanaryAbsent(h, ERROR_CANARY);
  h.elements.token.value = ERROR_CANARY;
  await h.window.emit('unhandledrejection');
  assert.equal(h.elements.token.value, '');
  assertCanaryAbsent(h, ERROR_CANARY);
});

test('SEC-13 options HTML keeps the pairing token input concealed by default', async () => {
  const html = await readFile(path.join(root, 'extension/options.html'), 'utf8');
  assert.match(html, /type="password"/);
});
