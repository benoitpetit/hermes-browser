import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import WebSocket from 'ws';
import {
  CREDENTIAL_FRAGMENT_MIN,
  launchChrome,
  pairExtension,
  validateChromeExtraArgs,
} from '../scripts/chrome-launch.mjs';
import { createCdpBroker, cdpAuthHeaders } from '../src/cdp-broker.mjs';
import {
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
  cdpBrokerProofBody,
} from '../src/cdp-broker-protocol.mjs';
import { registerIsolation } from './test-isolation.mjs';

const CREDENTIAL = '06'.repeat(32);
const PAIR_TOKEN = '07'.repeat(32);
const CANARY = '0123456789abcdef'.repeat(4);
const PAIRING_DOM_CANARY = 'deadbeefcafe1234'.repeat(4);
const PAIRING_EXTENSION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function syntheticChild() {
  const child = new EventEmitter();
  child.pid = 960000;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.emit('exit', 0);
    }
    return true;
  };
  return child;
}

function fakeBroker(port = 43441) {
  return {
    endpoint: `http://127.0.0.1:${port}`,
    webSocketEndpoint: `ws://127.0.0.1:${port}`,
    port,
    async close() {},
  };
}

const noGroupKill = () => { throw new Error('synthetic process group unavailable'); };

function proofResponse(body = cdpBrokerProofBody(), headers = {}) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ [CDP_BROKER_HEADER]: CDP_BROKER_VERSION, ...headers }),
    async json() { return body; },
  };
}

function targetResponse(target) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    async json() { return target; },
  };
}

function launchForReadiness(iso, profile, fetchImpl) {
  return launchChrome({
    chromePath: '/synthetic/chrome',
    profile,
    extension: '/synthetic/extension',
    platform: 'linux', // Injected POSIX policy simulation; no real transport.
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    timeoutMs: 250,
    detached: false,
    credentialFactory: () => CREDENTIAL,
    spawnImpl: () => syntheticChild(),
    brokerFactory: async () => fakeBroker(),
    fetchImpl,
    killImpl: noGroupKill,
  });
}

test('SEC-08 waitForDevTools rejects native-like proof before credential disclosure', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-readiness-native-proof-' });
  const cases = [
    ['header', proofResponse(cdpBrokerProofBody(), { [CDP_BROKER_HEADER]: '2' })],
    ['body', proofResponse({ family: 'native-chrome', version: CDP_BROKER_VERSION })],
  ];
  for (const [label, response] of cases) {
    const calls = [];
    const launched = await launchForReadiness(iso, path.join(iso.root, `profile-${label}`), async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith(CDP_BROKER_PROOF_PATH)) return response;
      return targetResponse({ product: 'NativeChrome' });
    });
    try {
      await assert.rejects(launched.waitForDevTools(), /proof/i, label);
      assert.equal(calls.length, 1, `${label}: only the public proof may be requested`);
      assert.ok(calls[0].url.endsWith(CDP_BROKER_PROOF_PATH), label);
      assert.equal(calls[0].options?.headers?.authorization, undefined, label);
      assert.equal(calls[0].options?.headers?.['x-hermes-cdp-credential'], undefined, label);
      assert.equal(JSON.stringify(calls).includes(CREDENTIAL), false, `${label}: credential leaked`);
    } finally {
      await launched.stop();
    }
  }
});

test('SEC-08 waitForDevTools fetches public proof before authenticated version discovery', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-readiness-proof-order-' });
  const calls = [];
  const launched = await launchForReadiness(iso, path.join(iso.root, 'profile'), async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith(CDP_BROKER_PROOF_PATH)) return proofResponse();
    if (url.endsWith('/json/version')) return targetResponse({ product: 'SyntheticChrome' });
    throw new Error(`unexpected readiness URL: ${url}`);
  });
  try {
    const version = await launched.waitForDevTools();
    assert.equal(version.product, 'SyntheticChrome');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith(CDP_BROKER_PROOF_PATH), 'proof must be first');
    assert.equal(calls[0].options?.method, 'GET');
    assert.equal(calls[0].options?.headers?.authorization, undefined);
    assert.equal(calls[0].options?.headers?.['x-hermes-cdp-credential'], undefined);
    assert.ok(calls[1].url.endsWith('/json/version'), 'authenticated discovery must follow proof');
    assert.equal(calls[1].options?.headers?.authorization, `Bearer ${CREDENTIAL}`);
  } finally {
    await launched.stop();
  }
});

test('SEC-08 child stdio errors are contained and fail readiness closed', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-readiness-stdio-error-' });
  const calls = [];
  const launched = await launchForReadiness(iso, path.join(iso.root, 'profile'), async (url) => {
    calls.push(String(url));
    if (String(url).endsWith(CDP_BROKER_PROOF_PATH)) return proofResponse();
    throw new Error('authenticated discovery must not follow a stdio failure');
  });
  try {
    assert.doesNotThrow(() => {
      launched.child.stdout.emit('error', new Error('synthetic stdout ECONNRESET'));
      launched.child.stderr.emit('error', new Error('synthetic stderr ECONNRESET'));
    });
    await assert.rejects(launched.waitForDevTools(), /stdio/i);
    assert.equal(calls.some((url) => url.endsWith('/json/version')), false);
  } finally {
    await launched.stop();
  }
});

test('SEC-08 pairing requires public proof before authenticated discovery or WebSocket', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pair-proof-' });
  const calls = [];
  let webSockets = 0;
  class ForbiddenWebSocket {
    constructor() { webSockets += 1; throw new Error('unexpected WebSocket'); }
  }
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return proofResponse({ family: 'native-chrome', version: '1' }, { [CDP_BROKER_HEADER]: '2' });
  };
  await assert.rejects(pairExtension({
    endpoint: 'http://127.0.0.1:43441',
    credential: CREDENTIAL,
    token: PAIR_TOKEN,
    timeoutMs: 5,
    fetchImpl,
    WebSocketImpl: ForbiddenWebSocket,
  }), /proof|broker/i);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith(CDP_BROKER_PROOF_PATH));
  assert.equal(calls[0].options?.headers?.authorization, undefined);
  assert.equal(webSockets, 0);
});

test('SEC-08 pairing rejects target/socket identity and pathname mismatches before WebSocket', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pair-target-' });
  for (const socketPath of ['/devtools/page/target-B', '/devtools/browser/target-A', '/devtools/page/wrong']) {
    let webSockets = 0;
    class ForbiddenWebSocket {
      constructor() { webSockets += 1; throw new Error('unexpected WebSocket'); }
    }
    const fetchImpl = async (url) => {
      if (url.endsWith(CDP_BROKER_PROOF_PATH)) return proofResponse();
      return targetResponse({
        id: 'target-A',
        targetId: 'target-A',
        url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/options.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:43441${socketPath}`,
      });
    };
    await assert.rejects(pairExtension({
      endpoint: 'http://127.0.0.1:43441',
      credential: CREDENTIAL,
      token: PAIR_TOKEN,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      timeoutMs: 20,
      fetchImpl,
      WebSocketImpl: ForbiddenWebSocket,
    }), /target|pathname|socket/i);
    assert.equal(webSockets, 0, socketPath);
  }
});

class PairTransport extends EventEmitter {
  sent = [];
  targets = [];
  nextSession = 1;
  send(raw) {
    const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
    this.sent.push(message);
    let result = {};
    if (message.method === 'Target.createTarget') {
      const targetId = 'target-A';
      this.targets = [{ targetId, type: 'page', title: '', url: message.params.url, attached: false }];
      result = { targetId };
    } else if (message.method === 'Target.getTargets') {
      result = { targetInfos: this.targets };
    } else if (message.method === 'Target.attachToTarget') {
      result = { sessionId: `pair-session-${this.nextSession++}` };
    } else if (message.method === 'Runtime.evaluate') {
      const expression = String(message.params?.expression ?? '');
      result = expression.includes('bridge-status')
        ? { result: { value: { status: 'ok', bridge: 'Connected', reconnectDisabled: true } } }
        : { result: { value: true } };
    }
    queueMicrotask(() => this.emit('message', {
      id: message.id,
      ...(message.sessionId ? { sessionId: message.sessionId } : {}),
      result,
    }));
  }
  close() {}
}

test('SEC-08 valid pairing fetches proof without secret and negotiates hermes-cdp-v1', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pair-valid-' });
  const transport = new PairTransport();
  const broker = await createCdpBroker({ transport, credential: CREDENTIAL });
  t.after(() => broker.close());
  const calls = [];
  let offeredProtocol;
  class ObservedWebSocket extends WebSocket {
    constructor(url, protocols, options) {
      if (protocols && typeof protocols === 'object' && !Array.isArray(protocols)) {
        options = protocols;
        protocols = undefined;
      }
      offeredProtocol = protocols;
      super(url, protocols, options);
    }
  }
  const fetchImpl = (url, options) => {
    calls.push({ url, options });
    return fetch(url, options);
  };
  const state = await pairExtension({
    endpoint: broker.endpoint,
    credential: CREDENTIAL,
    token: PAIR_TOKEN,
    extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    timeoutMs: 2000,
    fetchImpl,
    WebSocketImpl: ObservedWebSocket,
  });
  assert.equal(state.bridge, 'Connected');
  const proof = calls.find((call) => call.url.endsWith(CDP_BROKER_PROOF_PATH));
  assert.ok(proof, 'proof must be fetched');
  assert.equal(proof.options?.headers?.authorization, undefined);
  assert.equal(proof.options?.headers?.[CDP_BROKER_HEADER], undefined);
  const discovery = calls.find((call) => call.url.includes('/json/new'));
  assert.ok(discovery, 'authenticated discovery must follow proof');
  assert.equal(discovery.options.headers.authorization, `Bearer ${CREDENTIAL}`);
  assert.equal(offeredProtocol, CDP_BROKER_PROTOCOL);
});

class PairingDomHarness {
  constructor({ canary = PAIRING_DOM_CANARY, insertTextError = false, hidden = false, clearOnSubmit = true } = {}) {
    this.canary = canary;
    this.insertTextError = insertTextError;
    this.clearOnSubmit = clearOnSubmit;
    this.valueAfterSubmit = null;
    this.errorInputValue = null;
    this.sent = [];
    this.fetchCalls = [];
    this.evaluateSources = [];
    this.submittedValues = [];
    this.consoleLines = [];
    this.logLines = [];
    this.clipboardWrites = [];
    this.formSubmissions = 0;
    this.reconnectClicks = 0;
    this.closeCalls = 0;
    this.state = { status: 'ok', bridge: 'Offline', reconnectDisabled: true };

    const harness = this;
    this.input = {
      value: '',
      defaultValue: '',
      attributes: {},
      focus() { harness.document.activeElement = harness.input; },
      setAttribute(name, value) { harness.input.attributes[name] = String(value); },
    };
    const form = {
      requestSubmit() {
        harness.formSubmissions += 1;
        const submitted = harness.input.value;
        harness.submittedValues.push(submitted);
        // By default model the options page's own write-only submit cleanup.
        // A test can disable it to prove the launcher's finally block also
        // clears the transient value independently.
        if (harness.clearOnSubmit) harness.clearInput();
        harness.valueAfterSubmit = harness.input.value;
        if (submitted === harness.canary) harness.state.bridge = 'Connected';
        else harness.state.status = 'validation-error';
      },
    };
    const elements = {
      token: this.input,
      'pairing-form': form,
      status: { get textContent() { return harness.state.status; } },
      'bridge-status': { get textContent() { return harness.state.bridge; } },
      reconnect: {
        get disabled() { return harness.state.reconnectDisabled; },
        click() { harness.reconnectClicks += 1; },
      },
    };
    this.document = {
      visibilityState: hidden ? 'hidden' : 'visible',
      activeElement: null,
      getElementById(id) { return elements[id] ?? null; },
      execCommand(command) {
        harness.clipboardWrites.push({ command, value: harness.input.value });
        return true;
      },
    };
    const sandbox = {
      document: this.document,
      console: {},
      navigator: {
        clipboard: {
          async writeText(text) { harness.clipboardWrites.push(String(text)); },
        },
      },
    };
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      sandbox.console[level] = (...args) => {
        const line = `${level}: ${args.map(String).join(' ')}`;
        harness.consoleLines.push(line);
        if (level === 'warn' || level === 'error') harness.logLines.push(line);
      };
    }
    sandbox.window = sandbox;
    this.context = createContext(sandbox);
  }

  clearInput() {
    this.input.value = '';
    this.input.defaultValue = '';
    this.input.attributes.value = '';
  }

  async respond(message) {
    const { id, method } = message;
    try {
      if (method === 'Runtime.evaluate') {
        const expression = String(message.params?.expression ?? '');
        this.evaluateSources.push(expression);
        try {
          const value = await runInContext(expression, this.context);
          return { id, result: { result: { value } } };
        } catch (error) {
          return { id, result: { exceptionDetails: { text: error instanceof Error ? error.message : String(error) } } };
        }
      }
      if (method === 'Input.insertText') {
        const text = String(message.params?.text ?? '');
        if (this.document.activeElement !== this.input) {
          return { id, error: { message: 'Synthetic input is not focused' } };
        }
        this.input.value += text;
        if (this.insertTextError) {
          // Model an uncertain failure after the browser applied the input so
          // error cleanup is proved against a populated password field.
          this.errorInputValue = this.input.value;
          return {
            id,
            error: {
              // Deliberately echo secret material to prove error redaction as
              // well as fail-closed behavior; this is synthetic canary data.
              message: `Synthetic Input.insertText failure echoed ${this.canary} and ${this.canary.slice(0, 12)}`,
            },
          };
        }
        return { id, result: {} };
      }
      if (method === 'Target.closeTarget') return { id, result: { closed: true } };
      return { id, error: { message: `Unexpected synthetic CDP method: ${method}` } };
    } catch (error) {
      return { id, error: { message: error instanceof Error ? error.message : String(error) } };
    }
  }

  async pair({ timeoutMs = 1500 } = {}) {
    const harness = this;
    class HarnessWebSocket extends EventEmitter {
      constructor(url, protocols, options) {
        super();
        this.url = url;
        this.protocol = protocols;
        this.options = options;
        harness.socket = this;
        queueMicrotask(() => this.emit('open'));
      }

      send(raw) {
        const message = JSON.parse(String(raw));
        harness.sent.push(message);
        queueMicrotask(() => {
          void harness.respond(message).then((response) => {
            this.emit('message', JSON.stringify(response));
          });
        });
      }

      close() { harness.closeCalls += 1; }
    }

    const endpoint = 'http://127.0.0.1:43441';
    const targetId = 'pairing-dom-target';
    const fetchImpl = async (url, options) => {
      this.fetchCalls.push({ url, options });
      if (url.endsWith(CDP_BROKER_PROOF_PATH)) return proofResponse();
      if (url.includes('/json/new')) {
        return targetResponse({
          id: targetId,
          targetId,
          type: 'page',
          url: `chrome-extension://${PAIRING_EXTENSION_ID}/options.html`,
          webSocketDebuggerUrl: `ws://127.0.0.1:43441/devtools/page/${targetId}`,
        });
      }
      throw new Error(`Unexpected synthetic pairing URL: ${url}`);
    };
    return pairExtension({
      endpoint,
      credential: CREDENTIAL,
      token: this.canary,
      extensionId: PAIRING_EXTENSION_ID,
      timeoutMs,
      fetchImpl,
      WebSocketImpl: HarnessWebSocket,
    });
  }
}

function assertNoPairingTokenFragments(value, token, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  assert.equal(text.includes(token), false, `${label} contained the raw pairing canary`);
  for (let length = CREDENTIAL_FRAGMENT_MIN; length < token.length; length += 1) {
    for (let start = 0; start + length <= token.length; start += 1) {
      const fragment = token.slice(start, start + length);
      assert.equal(text.includes(fragment), false, `${label} contained a ${length}-character pairing-token fragment`);
    }
  }
}

function assertPairingObservationSurfacesClean(harness, token, error = null) {
  // Exempt only the explicitly accepted text parameter, not the whole CDP
  // command: any other parameter or command must remain canary-free.
  const cdpCommands = harness.sent.map((message) => {
    if (message.method !== 'Input.insertText') return message;
    return {
      ...message,
      params: Object.fromEntries(Object.entries(message.params ?? {}).map(([name, value]) => [
        name,
        name === 'text' ? '[accepted-local-cdp-input]' : value,
      ])),
    };
  });
  const surfaces = {
    'Runtime.evaluate source': harness.evaluateSources.join('\n'),
    'CDP commands outside Input.insertText.params.text': cdpCommands,
    'pairing HTTP requests': harness.fetchCalls,
    console: harness.consoleLines,
    log: harness.logLines,
    clipboard: harness.clipboardWrites,
    'pairing error': error?.message ?? '',
  };
  for (const [label, value] of Object.entries(surfaces)) {
    assertNoPairingTokenFragments(value, token, label);
  }
}

function assertSafeInputCommands(harness, token, expectedCount = 1) {
  const commands = harness.sent.filter((message) => message.method === 'Input.insertText');
  assert.equal(commands.length, expectedCount);
  for (const command of commands) assert.deepEqual(command.params, { text: token });
}

test('SEC-13 pairing submit uses safe CDP input and clears synthetic token canaries', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec13-pairing-dom-submit-' });
  const harness = new PairingDomHarness({ clearOnSubmit: false });
  const state = await harness.pair();
  assertPairingObservationSurfacesClean(harness, PAIRING_DOM_CANARY);
  assert.equal(state.bridge, 'Connected');
  assertSafeInputCommands(harness, PAIRING_DOM_CANARY);
  assert.deepEqual(harness.submittedValues, [PAIRING_DOM_CANARY]);
  assert.equal(harness.formSubmissions, 1);
  assert.equal(harness.valueAfterSubmit, PAIRING_DOM_CANARY, 'fixture must leave submit cleanup to the launcher');
  assert.equal(harness.input.value, '', 'submitted token remained in the options input');
  assert.equal(harness.input.defaultValue, '', 'submitted token remained in defaultValue');
  assert.equal(harness.input.attributes.value, '', 'submitted token remained in the value attribute');
  assert.deepEqual(harness.clipboardWrites, []);
});

test('SEC-13 unavailable safe CDP input fails closed to manual pairing and clears errors', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec13-pairing-dom-error-' });
  const harness = new PairingDomHarness({ insertTextError: true });
  let caught = null;
  try {
    await harness.pair();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'pairing must not fall back to Runtime.evaluate token assignment');
  assert.match(caught.message, /Input\.insertText|safe.*input/i);
  assert.match(caught.message, /manual/i);
  assert.match(caught.message, /options\.html|Save pairing/i);
  assertPairingObservationSurfacesClean(harness, PAIRING_DOM_CANARY, caught);
  assertSafeInputCommands(harness, PAIRING_DOM_CANARY);
  assert.equal(harness.formSubmissions, 0, 'failed safe input must not submit a partial or empty token');
  assert.equal(harness.errorInputValue, PAIRING_DOM_CANARY, 'fixture must apply text before the uncertain error');
  assert.equal(harness.input.value, '', 'error path retained the options token');
  assert.equal(harness.input.defaultValue, '');
  assert.equal(harness.input.attributes.value, '');
});

test('SEC-13 hidden options page is cleared and never auto-submitted', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec13-pairing-dom-hide-' });
  const harness = new PairingDomHarness({ hidden: true });
  harness.input.value = PAIRING_DOM_CANARY;
  harness.input.defaultValue = PAIRING_DOM_CANARY;
  harness.input.attributes.value = PAIRING_DOM_CANARY;
  let caught = null;
  try {
    await harness.pair({ timeoutMs: 40 });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'the hidden synthetic page should not complete automated pairing');
  assert.equal(harness.formSubmissions, 0, 'hidden options page was auto-submitted');
  assertSafeInputCommands(harness, PAIRING_DOM_CANARY, 0);
  assert.equal(harness.input.value, '', 'hidden options page retained the token value');
  assert.equal(harness.input.defaultValue, '', 'hidden options page retained defaultValue');
  assert.equal(harness.input.attributes.value, '', 'hidden options page retained the value attribute');
  assertPairingObservationSurfacesClean(harness, PAIRING_DOM_CANARY, caught);
});

test('SEC-08 expanded security args are rejected before mkdir and spawn', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-expanded-args-' });
  const dangerous = [
    '--disable-features=SitePerProcess',
    '--disable-features=StrictOriginIsolation',
    '--disable-features=IsolateOrigins',
    '--disable-ppapi-sandbox',
    '--ignore-certificate-errors-spki-list=AAA',
    '--safebrowsing-disable-auto-update',
    '--disable-safebrowsing',
    '--safebrowsing-disable-extension-reporting',
  ];
  for (const flag of dangerous) assert.throws(() => validateChromeExtraArgs(flag), /security|sandbox|forbidden|certificate|safebrowsing|isolation/i, flag);

  for (const flag of dangerous) {
    const profile = path.join(iso.root, `profile-${dangerous.indexOf(flag)}`);
    let spawns = 0;
    await assert.rejects(launchChrome({
      chromePath: '/synthetic/chrome',
      profile,
      extension: '/synthetic/extension',
      platform: 'linux', // Injected POSIX policy simulation; no real transport.
      env: iso.spawnEnv({ CHROME_EXTRA_ARGS: flag }),
      spawnImpl: () => { spawns += 1; throw new Error('UNSAFE_SPAWN'); },
    }), /security|sandbox|forbidden|certificate|safebrowsing|isolation/i, flag);
    assert.equal(spawns, 0, flag);
    assert.equal(existsSync(profile), false, `${flag} must be rejected before mkdir`);
  }
});

test('SEC-08 launch strips every recognized credential environment alias', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-env-strip-' });
  const aliases = [
    'HERMES_BROWSER_CDP_CREDENTIAL',
    'HERMES_BROWSER_CDP_TOKEN',
    'HERMES_BROWSER_CDP_TOKEN_FILE',
    'HERMES_BROWSER_CDP_CREDENTIAL_FILE',
    'HERMES_BROWSER_REMOTE_DEBUG_CREDENTIAL',
    'HERMES_BROWSER_REMOTE_DEBUG_TOKEN',
    'HERMES_BROWSER_REMOTE_DEBUG_TOKEN_FILE',
    'HERMES_BROWSER_REMOTE_DEBUG_CREDENTIAL_FILE',
    'HERMES_BROWSER_CDP_AUTH_TOKEN',
    'HERMES_BROWSER_REMOTE_DEBUG_AUTH_TOKEN',
    'HERMES_BROWSER_CDP_TOKEN_PATH',
    'HERMES_BROWSER_CDP_CREDENTIAL_PATH',
    'HERMES_BROWSER_REMOTE_DEBUG_TOKEN_PATH',
    'HERMES_BROWSER_TOKEN',
    'HERMES_BROWSER_TOKEN_FILE',
  ];
  const overrides = { CHROME_EXTRA_ARGS: '' };
  for (const alias of aliases) overrides[alias] = `synthetic-${alias}`;
  let childEnv;
  const launched = await launchChrome({
    chromePath: '/synthetic/chrome',
    profile: path.join(iso.root, 'profile'),
    extension: '/synthetic/extension',
    platform: 'linux', // Injected POSIX policy simulation; no real transport.
    env: iso.spawnEnv(overrides),
    spawnImpl: (_command, _args, options) => { childEnv = options.env; return syntheticChild(); },
    brokerFactory: async () => fakeBroker(),
    killImpl: noGroupKill,
  });
  t.after(() => launched.stop());
  for (const alias of aliases) assert.equal(Object.hasOwn(childEnv, alias), false, alias);
  assert.equal(childEnv.HERMES_BROWSER_EXTENSION_ID, iso.env.HERMES_BROWSER_EXTENSION_ID);
});

test('SEC-08 streaming redaction covers substantial prefix, suffix, middle, and interleaved fragments', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-redaction-fragments-' });
  let logged = '';
  const launched = await launchChrome({
    chromePath: '/synthetic/chrome',
    profile: path.join(iso.root, 'profile'),
    extension: '/synthetic/extension',
    platform: 'linux', // Injected POSIX policy simulation; no real transport.
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    credentialFactory: () => CANARY,
    spawnImpl: () => syntheticChild(),
    brokerFactory: async () => fakeBroker(),
    killImpl: noGroupKill,
    onLog: (chunk) => { logged += chunk; },
  });
  const fragments = [
    CANARY.slice(0, 16),
    CANARY.slice(-16),
    CANARY.slice(20, 36),
    CANARY.slice(0, 8),
    CANARY.slice(8, 16),
    CANARY.slice(32, 44),
  ];
  const writes = [
    CANARY,
    fragments[0],
    ' ordinary-prefix ',
    fragments[1],
    ' ordinary-middle ',
    fragments[2],
    fragments[3], ' interleaved ', fragments[4], ' | ', fragments[5],
  ];
  for (const chunk of writes) {
    launched.child.stdout.write(chunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
  for (const character of CANARY.slice(40, 52)) {
    launched.child.stdout.write(character);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await launched.stop();
  for (const fragment of [...fragments, CANARY.slice(40, 52)]) {
    assert.ok(fragment.length >= 8);
    assert.equal(logged.includes(fragment), false, `log leaked fragment ${fragment}`);
    assert.equal(launched.getLog().includes(fragment), false, `getLog leaked fragment ${fragment}`);
  }
  assert.equal(logged.includes(CANARY), false);
  assert.equal(existsSync(launched.tokenFile), false, 'stop must remove the synthetic credential file');
});

test('SEC-08 post-spawn launch errors carry a non-enumerable live handle for launcher cleanup', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-post-spawn-error-' });
  const child = syntheticChild();
  child.kill = () => true; // Keep the synthetic child alive after SIGTERM.
  let caught;
  try {
    await launchChrome({
      chromePath: '/synthetic/chrome',
      profile: path.join(iso.root, 'profile'),
      extension: '/synthetic/extension',
      platform: 'linux', // Injected POSIX policy simulation; no real transport.
      env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
      credentialFactory: () => CREDENTIAL,
      spawnImpl: () => child,
      brokerFactory: async () => { throw new Error('synthetic post-spawn broker failure'); },
      killImpl: noGroupKill,
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'synthetic launch must fail');
  const handle = caught.launched;
  assert.ok(handle, 'live post-spawn failure must expose an internal handle');
  assert.equal(handle.child, child);
  assert.equal(Object.prototype.propertyIsEnumerable.call(caught, 'launched'), false);
  assert.equal(Object.prototype.propertyIsEnumerable.call(handle, 'credential'), false);
  assert.equal(JSON.stringify(caught).includes(CREDENTIAL), false);
  assert.equal(JSON.stringify(handle).includes(CREDENTIAL), false);
  assert.equal(String(caught).includes(CREDENTIAL), false);
  t.after(async () => {
    child.exitCode = 0;
    child.emit('exit', 0);
    await handle.stop();
  });
});

test('SEC-08 launch onSpawn precedes broker creation and proof-first readiness', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-onspawn-order-' });
  const events = [];
  const controller = new AbortController();
  let spawnContext;
  const child = syntheticChild();
  const launched = await launchChrome({
    chromePath: '/synthetic/chrome',
    profile: path.join(iso.root, 'profile'),
    extension: '/synthetic/extension',
    platform: 'linux', // Injected POSIX policy simulation; no real transport.
    env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
    credentialFactory: () => CREDENTIAL,
    signal: controller.signal,
    detached: false,
    spawnImpl: () => { events.push('spawn'); return child; },
    onSpawn: (spawned, context) => {
      events.push('onSpawn');
      assert.equal(spawned, child);
      spawnContext = context;
    },
    brokerFactory: async () => { events.push('broker'); return fakeBroker(); },
    fetchImpl: async (url) => {
      if (url.endsWith(CDP_BROKER_PROOF_PATH)) {
        events.push('proof');
        return proofResponse();
      }
      events.push('version');
      return targetResponse({ product: 'SyntheticChrome' });
    },
    killImpl: noGroupKill,
  });
  try {
    await launched.waitForDevTools();
    assert.deepEqual(events, ['spawn', 'onSpawn', 'broker', 'proof', 'version']);
    assert.equal(spawnContext.detached, false);
    assert.equal(spawnContext.profile, launched.profile);
    assert.equal(spawnContext.tokenFile, launched.tokenFile);
    assert.equal(typeof spawnContext.stop, 'function');
    assert.ok(spawnContext.signal instanceof AbortSignal);
  } finally {
    await launched.stop();
  }
});

test('SEC-08 launch abort inside onSpawn cleans the child before broker creation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-onspawn-abort-' });
  const controller = new AbortController();
  const child = syntheticChild();
  const events = [];
  let brokerCalls = 0;
  let launched;
  let caught;
  try {
    launched = await launchChrome({
      chromePath: '/synthetic/chrome',
      profile: path.join(iso.root, 'profile'),
      extension: '/synthetic/extension',
      platform: 'linux', // Injected POSIX policy simulation; no real transport.
      env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
      credentialFactory: () => CREDENTIAL,
      signal: controller.signal,
      detached: false,
      spawnImpl: () => { events.push('spawn'); return child; },
      onSpawn: () => { events.push('onSpawn'); controller.abort(); },
      brokerFactory: async () => { brokerCalls += 1; return fakeBroker(); },
      killImpl: noGroupKill,
    });
  } catch (error) {
    caught = error;
  } finally {
    if (launched) await launched.stop();
  }
  assert.ok(caught, 'abort must reject launch');
  assert.match(caught.message, /abort/i);
  assert.deepEqual(events, ['spawn', 'onSpawn']);
  assert.equal(brokerCalls, 0);
  assert.equal(child.exitCode, 0, 'the spawned synthetic child must be terminated');
});

test('SEC-08 launch abort before spawn creates no child or broker', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-pre-spawn-abort-' });
  const controller = new AbortController();
  controller.abort();
  let spawns = 0;
  let brokerCalls = 0;
  let launched;
  let caught;
  try {
    launched = await launchChrome({
      chromePath: '/synthetic/chrome',
      profile: path.join(iso.root, 'profile'),
      extension: '/synthetic/extension',
      platform: 'linux', // Injected POSIX policy simulation; no real transport.
      env: iso.spawnEnv({ CHROME_EXTRA_ARGS: '' }),
      signal: controller.signal,
      spawnImpl: () => { spawns += 1; return syntheticChild(); },
      brokerFactory: async () => { brokerCalls += 1; return fakeBroker(); },
      killImpl: noGroupKill,
    });
  } catch (error) {
    caught = error;
  } finally {
    if (launched) await launched.stop();
  }
  assert.ok(caught, 'pre-aborted launch must reject');
  assert.match(caught.message, /abort/i);
  assert.equal(spawns, 0);
  assert.equal(brokerCalls, 0);
});
