// Synthetic-only behavioral proofs for the live options-page pairing path.
// No real Chrome, Hermes home, profile, credential, cookie, or clipboard is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import * as helpers from '../scripts/live-e2e-helpers.mjs';
import { CREDENTIAL_FRAGMENT_MIN } from '../scripts/chrome-launch.mjs';
import { registerIsolation } from './test-isolation.mjs';

const CANARY = 'deadbeefcafe1234'.repeat(4);
const FRAGMENT_MIN = CREDENTIAL_FRAGMENT_MIN;
const EXTENSION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function textOf(value) {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? String(value);
}

function assertNoTokenFragments(value, label, token = CANARY) {
  const text = textOf(value);
  assert.equal(text.includes(token), false, `${label} contained the complete pairing canary`);
  for (let length = FRAGMENT_MIN; length < token.length; length += 1) {
    for (let start = 0; start + length <= token.length; start += 1) {
      const fragment = token.slice(start, start + length);
      assert.equal(text.includes(fragment), false, `${label} contained a ${length}-character token fragment`);
    }
  }
}

class LivePairingHarness {
  constructor({
    hidden = false,
    focusFails = false,
    focusError = false,
    insertTextError = false,
    insertTextErrorResponse = false,
    clearOnSubmit = false,
    validationError = false,
    storageError = false,
    hideBeforeSubmit = false,
    lifecycleEvent = null,
  } = {}) {
    this.hidden = hidden;
    this.focusFails = focusFails;
    this.focusError = focusError;
    this.insertTextError = insertTextError;
    this.insertTextErrorResponse = insertTextErrorResponse;
    this.clearOnSubmit = clearOnSubmit;
    this.validationError = validationError;
    this.storageError = storageError;
    this.hideBeforeSubmit = hideBeforeSubmit;
    this.lifecycleEvent = lifecycleEvent;
    this.sent = [];
    this.responses = [];
    // Hostile transport inputs are kept separate from public CDP results so
    // the redaction boundary can be proved without hiding a raw fixture echo.
    this.transportErrors = [];
    this.evaluateSources = [];
    this.cdpEvents = [];
    this.observedEvents = [];
    this.eventObservers = new Set();
    this.observerInstalled = false;
    this.consoleLines = [];
    this.logLines = [];
    this.clipboardWrites = [];
    this.fetchCalls = [];
    this.submittedValues = [];
    this.passwordReads = [];
    this.errorInputValue = null;
    this.valueAfterSubmit = null;
    this.formSubmissions = 0;
    this.focusCalls = 0;
    this.reconnectClicks = 0;
    this.nextId = 1;
    this.activeCommand = null;
    this.state = { status: 'ok', bridge: 'Offline', reconnectDisabled: true };
    this.listeners = new Map();

    const harness = this;
    this.input = {
      _value: '',
      _defaultValue: '',
      attributes: {},
      focus() {
        harness.focusCalls += 1;
        if (!harness.focusFails && !harness.hidden) harness.document.activeElement = harness.input;
      },
      setAttribute(name, value) { harness.input.attributes[name] = String(value); },
    };
    Object.defineProperties(this.input, {
      value: {
        get() {
          harness.passwordReads.push(`${harness.activeCommand ?? 'fixture'}:value`);
          return harness.input._value;
        },
        set(value) { harness.input._value = String(value); },
      },
      defaultValue: {
        get() {
          harness.passwordReads.push(`${harness.activeCommand ?? 'fixture'}:defaultValue`);
          return harness.input._defaultValue;
        },
        set(value) { harness.input._defaultValue = String(value); },
      },
    });

    const form = {
      requestSubmit() {
        harness.formSubmissions += 1;
        // This read belongs to the synthetic options-page submit handler, not
        // to a CDP evaluation or response. The production controller must never
        // perform this read in JavaScript or return it over CDP.
        harness.activeCommand = 'fixture-submit';
        const submitted = harness.input.value;
        harness.activeCommand = null;
        harness.submittedValues.push(submitted);
        harness.valueAfterSubmit = submitted;
        if (harness.lifecycleEvent) harness.emitLifecycle(harness.lifecycleEvent);
        if (harness.clearOnSubmit) harness.clearInput();
        if (harness.validationError) {
          harness.state.status = 'validation-error';
          harness.emitConsole('warn', 'Invalid pairing input');
          return;
        }
        if (harness.storageError) {
          harness.state.status = 'storage-error';
          harness.emitConsole('error', 'Pairing storage failed');
          return;
        }
        if (submitted === CANARY) harness.state.bridge = 'Connected';
        else harness.state.status = 'validation-error';
        harness.emitConsole('log', 'Pairing submit observed');
      },
    };
    const elements = {
      token: this.input,
      'pairing-form': form,
      'bridge-port': { value: '8766' },
      status: { get textContent() { return harness.state.status; } },
      'bridge-status': { get textContent() { return harness.state.bridge; } },
      reconnect: {
        get disabled() { return harness.state.reconnectDisabled; },
        click() {
          harness.reconnectClicks += 1;
          harness.state.bridge = 'Connected';
        },
      },
    };
    this.document = {
      get visibilityState() { return harness.hidden ? 'hidden' : 'visible'; },
      activeElement: null,
      getElementById(id) { return elements[id] ?? null; },
      addEventListener(type, listener) { harness.addListener(`document:${type}`, listener); },
      execCommand(command) {
        harness.clipboardWrites.push({ command, value: harness.input._value });
        return true;
      },
    };
    const sandbox = {
      document: this.document,
      navigator: {
        clipboard: {
          async writeText(text) { harness.clipboardWrites.push(String(text)); },
        },
      },
      console: {},
      addEventListener(type, listener) { harness.addListener(`window:${type}`, listener); },
      removeEventListener() {},
      fetch: async (url, options) => {
        harness.fetchCalls.push({ url, options });
        return { ok: true, async json() { return {}; } };
      },
    };
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      sandbox.console[level] = (...args) => harness.emitConsole(level, args.map(String).join(' '));
    }
    sandbox.window = sandbox;
    this.context = createContext(sandbox);
    this.sandbox = sandbox;

    // Model the already-owned options page lifecycle handlers. These are
    // synthetic fixture behavior, not a claim about a real Chrome event trace.
    this.document.addEventListener('visibilitychange', () => {
      if (this.hidden) this.clearInput();
    });
    for (const type of ['pagehide', 'error', 'unhandledrejection']) {
      sandbox.addEventListener(type, () => this.clearInput());
    }
  }

  addListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emitLifecycle(type) {
    for (const listener of this.listeners.get(`window:${type}`) ?? []) listener({ type });
    if (type === 'pagehide') {
      this.emitEvent({ method: 'Page.lifecycleEvent', params: { name: 'pagehide' } });
      this.hidden = true;
      this.emitEvent({ method: 'Page.lifecycleEvent', params: { name: 'hidden' } });
      for (const listener of this.listeners.get('document:visibilitychange') ?? []) listener({ type });
    } else {
      this.emitEvent({
        method: 'Runtime.exceptionThrown',
        params: { exceptionDetails: { text: type } },
      });
    }
  }

  onEvent(listener) {
    this.eventObservers.add(listener);
    return () => this.eventObservers.delete(listener);
  }

  emitEvent(message) {
    this.cdpEvents.push(message);
    for (const observer of [...this.eventObservers]) observer(message);
  }

  emitConsole(level, message) {
    const line = `${level}: ${message}`;
    this.consoleLines.push(line);
    if (level === 'warn' || level === 'error') this.logLines.push(line);
    this.emitEvent({
      method: 'Runtime.consoleAPICalled',
      params: { type: level, args: [{ value: String(message) }] },
    });
    if (level === 'warn' || level === 'error') {
      this.emitEvent({
        method: 'Log.entryAdded',
        params: { entry: { level, text: String(message) } },
      });
    }
  }

  clearInput() {
    this.input._value = '';
    this.input._defaultValue = '';
    this.input.attributes.value = '';
  }

  setInput(value) {
    this.input._value = String(value);
    this.input._defaultValue = String(value);
    this.input.attributes.value = String(value);
  }

  assertCleared() {
    assert.equal(this.input._value, '', 'password value survived cleanup');
    assert.equal(this.input._defaultValue, '', 'defaultValue survived cleanup');
    assert.equal(this.input.attributes.value, '', 'value attribute survived cleanup');
  }

  async send(method, params = {}) {
    const id = this.nextId++;
    const message = { id, method, params };
    this.sent.push(message);
    this.activeCommand = method;
    try {
      let result;
      if (method === 'Runtime.evaluate') {
        const expression = String(params?.expression ?? '');
        this.evaluateSources.push(expression);
        if (this.focusError && expression.includes('input.focus()')) {
          throw new Error(`Synthetic focus failure echoed ${CANARY} and ${CANARY.slice(0, 12)}`);
        }
        try {
          const value = await runInContext(expression, this.context);
          result = { result: { value } };
        } catch (error) {
          result = { exceptionDetails: { text: error instanceof Error ? error.message : String(error) } };
        }
      } else if (method === 'Input.insertText') {
        if (this.hidden || this.document.activeElement !== this.input) {
          throw new Error('Synthetic Input.insertText requires a visible focused field');
        }
        const text = String(params?.text ?? '');
        this.input._value += text;
        if (this.hideBeforeSubmit) {
          this.emitLifecycle('pagehide');
        }
        if (this.insertTextErrorResponse) {
          this.errorInputValue = this.input._value;
          const message = `Synthetic input error response echoed ${CANARY} and ${CANARY.slice(0, 12)}`;
          this.transportErrors.push({ id, method, error: message });
          return { error: { message } };
        }
        if (this.insertTextError) {
          // Model an uncertain error after the browser applied the text.
          this.errorInputValue = this.input._value;
          throw new Error(`Synthetic input failure echoed ${CANARY} and ${CANARY.slice(0, 12)}`);
        }
        result = {};
      } else if (method === 'Runtime.enable' || method === 'Page.enable' || method === 'Log.enable') {
        result = {};
      } else {
        throw new Error(`Unexpected synthetic CDP method: ${method}`);
      }
      this.responses.push({ id, method, result });
      return result;
    } catch (error) {
      this.transportErrors.push({ id, method, error: String(error?.message ?? error) });
      throw error;
    } finally {
      this.activeCommand = null;
    }
  }
}

function controllerFor(harness, options = {}) {
  if (!harness.observerInstalled) {
    harness.observerInstalled = true;
    harness.onEvent((event) => harness.observedEvents.push(event));
  }
  return helpers.createLivePairingDomController({
    cdp: harness,
    token: CANARY,
    bridgePort: 34567,
    extensionId: EXTENSION_ID,
    ...options,
  });
}

function clock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms) => { time += ms; },
  };
}

async function runPairing(harness, options = {}) {
  const timer = clock();
  const controller = controllerFor(harness, options.controllerOptions);
  return helpers.runLivePairing({
    controller,
    timeoutMs: options.timeoutMs ?? 100,
    retryDelayMs: options.retryDelayMs ?? 5,
    now: timer.now,
    sleep: timer.sleep,
  });
}

function observationSurfaces(harness, error = null) {
  const commands = harness.sent.map((message) => {
    if (message.method !== 'Input.insertText') return message;
    return {
      ...message,
      params: Object.fromEntries(Object.entries(message.params ?? {}).map(([name, value]) => [
        name,
        name === 'text' ? '[accepted-local-cdp-input]' : value,
      ])),
    };
  });
  return {
    'CDP commands outside Input.insertText.params.text': commands,
    'CDP responses': harness.responses,
    'Runtime.evaluate sources': harness.evaluateSources,
    'Runtime.consoleAPICalled': harness.observedEvents.filter((event) => event.method === 'Runtime.consoleAPICalled'),
    'Log.entryAdded': harness.observedEvents.filter((event) => event.method === 'Log.entryAdded'),
    'Page.lifecycleEvent': harness.observedEvents.filter((event) => event.method === 'Page.lifecycleEvent'),
    'Runtime.exceptionThrown': harness.observedEvents.filter((event) => event.method === 'Runtime.exceptionThrown'),
    console: harness.consoleLines,
    log: harness.logLines,
    HTTP: harness.fetchCalls,
    clipboard: harness.clipboardWrites,
    errors: error?.message ?? '',
  };
}

function assertObservationsClean(harness, error = null) {
  for (const [label, value] of Object.entries(observationSurfaces(harness, error))) {
    assertNoTokenFragments(value, label);
  }
}

function assertSafeInput(harness, expected = 1) {
  const commands = harness.sent.filter((message) => message.method === 'Input.insertText');
  assert.equal(commands.length, expected);
  for (const command of commands) assert.deepEqual(command.params, { text: CANARY });
}

function assertManualError(error) {
  assert.equal(error?.code, 'ERR_HERMES_PAIRING_MANUAL_INPUT_REQUIRED');
  assert.match(error.message, /manual/i);
  assert.match(error.message, /options\.html|Save pairing/i);
  assert.match(error.message, /No Runtime\.evaluate token fallback/i);
  assertNoTokenFragments(error.message, 'manual pairing error');
}

test('live pairing submit uses static CDP operations and Input.insertText only', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-submit-' });
  const harness = new LivePairingHarness({ clearOnSubmit: false });
  const state = await runPairing(harness);
  assert.equal(state?.bridge, 'Connected');
  assert.equal(harness.formSubmissions, 1);
  assert.deepEqual(harness.submittedValues, [CANARY]);
  assert.equal(harness.valueAfterSubmit, CANARY, 'fixture must leave submit cleanup to the controller');
  assertSafeInput(harness);
  assert.equal(harness.passwordReads.some((entry) => entry.startsWith('Runtime.evaluate')), false, 'Runtime.evaluate read the password value');
  assert.equal(harness.passwordReads.filter((entry) => entry === 'fixture-submit:value').length, 1);
  harness.assertCleared();
  assertObservationsClean(harness);
  assert.equal(harness.observedEvents.some((event) => event.method === 'Runtime.consoleAPICalled'), true, 'console observer must be non-vacuous');
  assert.deepEqual(harness.clipboardWrites, []);
  assert.equal(harness.sent.some((message) => message.method === 'Runtime.evaluate' && String(message.params?.expression).includes('requestSubmit')), true);
  assert.equal(harness.sent.some((message) => message.method === 'Runtime.evaluate' && String(message.params?.expression).includes('defaultValue')), true);
});

test('live pairing focus failure is manual-only with zero input and zero submit', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-focus-' });
  const harness = new LivePairingHarness({ focusFails: true });
  harness.setInput(CANARY);
  const controller = controllerFor(harness);
  let caught = null;
  try { await controller.submitPairing(); } catch (error) { caught = error; }
  assertManualError(caught);
  assertSafeInput(harness, 0);
  assert.equal(harness.formSubmissions, 0);
  harness.assertCleared();
  assertObservationsClean(harness, caught);
});

test('live pairing thrown focus error is redacted manual-only and clears prefilled input', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-focus-error-' });
  const harness = new LivePairingHarness({ focusError: true });
  harness.setInput(CANARY);
  const controller = controllerFor(harness);
  let caught = null;
  try { await controller.submitPairing(); } catch (error) { caught = error; }
  assertManualError(caught);
  assertSafeInput(harness, 0);
  assert.equal(harness.formSubmissions, 0);
  harness.assertCleared();
  assertObservationsClean(harness, caught);
});

test('live pairing uncertain Input.insertText error clears populated field without fallback', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-input-error-' });
  const harness = new LivePairingHarness({ insertTextError: true });
  const controller = controllerFor(harness);
  let caught = null;
  try { await controller.submitPairing(); } catch (error) { caught = error; }
  assertManualError(caught);
  assertSafeInput(harness);
  assert.equal(harness.errorInputValue, CANARY, 'fixture must apply text before the uncertain error');
  assert.equal(harness.formSubmissions, 0, 'unsafe input must not submit');
  assert.equal(harness.sent.some((message) => message.method === 'Runtime.evaluate' && String(message.params?.expression).includes('requestSubmit')), false);
  assert.equal(harness.transportErrors.some((entry) => entry.error.includes(CANARY)), true, 'fixture must exercise hostile transport-error redaction');
  assertNoTokenFragments(helpers.redactLivePairingText(harness.transportErrors[0].error, CANARY), 'redacted transport error');
  harness.assertCleared();
  assertObservationsClean(harness, caught);
});

test('live pairing CDP error response for Input.insertText also fails closed', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-input-response-' });
  const harness = new LivePairingHarness({ insertTextErrorResponse: true });
  const controller = controllerFor(harness);
  let caught = null;
  try { await controller.submitPairing(); } catch (error) { caught = error; }
  assertManualError(caught);
  assertSafeInput(harness);
  assert.equal(harness.errorInputValue, CANARY);
  assert.equal(harness.formSubmissions, 0);
  harness.assertCleared();
  assertObservationsClean(harness, caught);
});

test('live pairing hidden page is cleared without focus, input, or submit', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-hidden-' });
  const harness = new LivePairingHarness({ hidden: true });
  harness.setInput(CANARY);
  const state = await runPairing(harness, { timeoutMs: 20, retryDelayMs: 5 });
  assert.equal(state, null);
  assert.equal(harness.focusCalls, 0);
  assertSafeInput(harness, 0);
  assert.equal(harness.formSubmissions, 0);
  harness.assertCleared();
  assertObservationsClean(harness);
});

test('live pairing read of a hidden page clears immediately without automation', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-hidden-read-' });
  const harness = new LivePairingHarness({ hidden: true });
  harness.setInput(CANARY);
  const controller = controllerFor(harness);
  const state = await controller.readOptionsState();
  assert.equal(state.hidden, true);
  harness.assertCleared();
  assert.equal(harness.focusCalls, 0);
  assertSafeInput(harness, 0);
  assert.equal(harness.formSubmissions, 0);
  assertObservationsClean(harness);
});

test('live pairing pagehide before submit prevents submission and clears the field', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-pagehide-' });
  const harness = new LivePairingHarness({ hideBeforeSubmit: true });
  const controller = controllerFor(harness);
  const result = await controller.submitPairing();
  assert.equal(result, 'hidden');
  assert.equal(harness.observedEvents.some((event) => event.method === 'Page.lifecycleEvent' && event.params?.name === 'pagehide'), true);
  assertSafeInput(harness);
  assert.equal(harness.formSubmissions, 0);
  harness.assertCleared();
  assertObservationsClean(harness);
});

test('live pairing validation and storage failures clear without token readback or leaks', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-form-errors-' });
  for (const mode of ['validationError', 'storageError']) {
    const harness = new LivePairingHarness({ [mode]: true });
    const controller = controllerFor(harness);
    await controller.submitPairing();
    assert.equal(harness.formSubmissions, 1, mode);
    assert.deepEqual(harness.submittedValues, [CANARY], mode);
    harness.assertCleared();
    const state = await controller.readOptionsState();
    assertNoTokenFragments(state, `${mode} state`);
    assert.equal(harness.observedEvents.some((event) => event.method === 'Runtime.consoleAPICalled'), true, `${mode} console observer`);
    assert.equal(harness.observedEvents.some((event) => event.method === 'Log.entryAdded'), true, `${mode} log observer`);
    assertObservationsClean(harness);
  }
});

test('live pairing error and unhandledrejection lifecycle cleanup is exercised synthetically', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-lifecycle-' });
  for (const event of ['error', 'unhandledrejection']) {
    const harness = new LivePairingHarness({ lifecycleEvent: event });
    const controller = controllerFor(harness);
    await controller.submitPairing();
    assert.equal(harness.formSubmissions, 1, event);
    assert.equal(harness.observedEvents.some((entry) => entry.method === 'Runtime.exceptionThrown'
      && entry.params?.exceptionDetails?.text === event), true, `${event} CDP observer`);
    assert.equal(harness.sent.some((message) => message.method === 'Runtime.evaluate'
      && String(message.params?.expression).includes("input.defaultValue = ''")
      && String(message.params?.expression).includes("input.setAttribute('value', '')")), true, `${event} static clear`);
    harness.assertCleared();
    assertObservationsClean(harness);
  }
});

test('pairing observation scanner rejects complete tokens and contiguous fragments on every surface', async (t) => {
  registerIsolation(t, { prefix: 'hermes-live-pairing-scanner-' });
  assert.match(CANARY, /^[a-f0-9]{64}$/);
  const cases = [
    ['CDP commands outside Input.insertText.params.text', (h, secret) => h.sent.push({ id: 900, method: 'Runtime.evaluate', params: { expression: secret } })],
    ['CDP responses', (h, secret) => h.responses.push({ id: 901, method: 'Runtime.evaluate', result: { result: { value: secret } } })],
    ['Runtime.evaluate sources', (h, secret) => h.evaluateSources.push(secret)],
    ['Runtime.consoleAPICalled', (h, secret) => h.emitEvent({ method: 'Runtime.consoleAPICalled', params: { args: [{ value: secret }] } })],
    ['Log.entryAdded', (h, secret) => h.emitEvent({ method: 'Log.entryAdded', params: { entry: { text: secret } } })],
    ['Page.lifecycleEvent', (h, secret) => h.emitEvent({ method: 'Page.lifecycleEvent', params: { name: secret } })],
    ['Runtime.exceptionThrown', (h, secret) => h.emitEvent({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: secret } } })],
    ['console', (h, secret) => h.consoleLines.push(secret)],
    ['log', (h, secret) => h.logLines.push(secret)],
    ['HTTP', (h, secret) => h.fetchCalls.push({ url: secret, options: {} })],
    ['clipboard', (h, secret) => h.clipboardWrites.push(secret)],
    ['errors', () => {}],
  ];
  for (const [label, inject] of cases) {
    for (const secret of [CANARY, CANARY.slice(7, 19)]) {
      const harness = new LivePairingHarness();
      controllerFor(harness); // Install the same CDP event observer as the proofs.
      inject(harness, secret);
      const error = label === 'errors' ? new Error(secret) : null;
      const surfaces = observationSurfaces(harness, error);
      assert.equal(Object.hasOwn(surfaces, label), true, `${label} surface must be wired`);
      assert.throws(
        () => assertNoTokenFragments(surfaces[label], label),
        secret === CANARY ? /complete pairing canary/ : /token fragment/,
        `${label} must reject the injected secret`,
      );
    }
  }
});
