import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { callBrowserCdp } from '../src/browser-remote.mjs';
import { captureCase } from '../src/capture-case.mjs';
import { createReaTools } from '../src/rea.mjs';
import { createHandoffIndex } from '../scripts/capture-rea.mjs';
import { createWatcherManager } from '../src/watch.mjs';
import {
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
  cdpBrokerProofBody,
} from '../src/cdp-broker-protocol.mjs';
import { registerIsolation } from './test-isolation.mjs';

const CREDENTIAL = 'ab'.repeat(32);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function tab(id = 1) {
  return {
    id,
    attached: true,
    selected: id === 1,
    target_id: `synthetic-target-${id}`,
    url: 'https://example.test/',
    title: 'Synthetic tab',
  };
}

function brokerFixture(respond = null) {
  const calls = [];
  const broker = {
    agentTabIds: new Set([1]),
    calls,
    status: () => ({ connected: true, attachedTabs: [tab()] }),
    request(method, params = {}, timeoutMs, options) {
      const call = { method, params, timeoutMs, options };
      calls.push(call);
      if (method === 'browser.tabs') return Promise.resolve([tab()]);
      if (respond) return respond(call);
      return Promise.resolve({ method, params });
    },
  };
  return broker;
}

test('REL-12 direct tool broker calls receive the MCP AbortSignal', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-direct-signal-' });
  const broker = brokerFixture();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  const controller = new AbortController();

  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' }, { signal: controller.signal });

  const press = broker.calls.find((call) => call.method === 'browser.press');
  assert.ok(press, 'the operation reached the synthetic broker');
  assert.equal(press.options?.signal, controller.signal);
  assert.ok(broker.calls.filter((call) => call.method === 'browser.tabs')
    .every((call) => call.options?.signal === controller.signal), 'inventory preflight carries the same signal');
});

test('REL-12 nested workflow broker calls receive the step AbortSignal', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-nested-signal-' });
  const broker = brokerFixture();
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  const controller = new AbortController();

  const result = await tools.get('browser_workflow').handler({
    tab_id: 1,
    steps: [{ action: 'browser_press', params: { key: 'Enter' } }],
  }, { signal: controller.signal });

  assert.equal(result.ok, true);
  const press = broker.calls.find((call) => call.method === 'browser.press');
  assert.ok(press?.options?.signal instanceof AbortSignal, 'the nested broker call receives a real step signal');
  assert.notEqual(press.options.signal, controller.signal, 'the step signal is linked to, but distinct from, the parent MCP signal');
  assert.equal(press.options.signal.aborted, false);
});

test('REL-12 captureCase forwards cancellation to every capture broker request', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-capture-signal-' });
  const controller = new AbortController();
  const calls = [];
  const broker = {
    request(method, params = {}, timeoutMs, options) {
      calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.network.list') return Promise.resolve([]);
      return Promise.resolve({ method, params });
    },
  };
  const outputDir = path.join(iso.root, 'capture');
  const result = await captureCase({
    broker,
    tabId: 1,
    outputDir,
    roots: [iso.root],
    cwd: iso.root,
    signal: controller.signal,
    options: {
      includes: { network: true, console: false, dom: false, frames: false, scripts: false, screenshots: false },
    },
  });

  assert.equal(result.status, 'complete');
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.options?.signal === controller.signal), 'all capture requests carry the caller signal');
});

test('REL-12 REA script execution receives the caller AbortSignal and explicit roots', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-rea-signal-' });
  const capture = path.join(iso.root, 'input', 'capture');
  await mkdir(capture, { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), '{"status":"complete"}\n');
  const controller = new AbortController();
  const seen = [];
  const tools = createReaTools({
    root: iso.root,
    env: iso.spawnEnv({
      HERMES_BROWSER_INPUT_ROOT: iso.root,
      HERMES_BROWSER_OUTPUT_ROOT: iso.root,
    }),
    cwd: iso.root,
    inputRoots: [iso.root],
    outputRoots: [iso.root],
    scriptRunner: async (script, args, options) => {
      seen.push({ script, args, options });
      return { stdout: '{"schema":"hermes-browser-rea-run-plan/1","commands":[]}\n', stderr: '' };
    },
  });

  const result = await tools.plan({ capture_dir: capture }, { signal: controller.signal });
  assert.equal(result.schema, 'hermes-browser-rea-run-plan/1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].options.signal, controller.signal);
  assert.equal(seen[0].options.env.HERMES_BROWSER_INPUT_ROOT, iso.root);
  assert.equal(seen[0].options.env.HERMES_BROWSER_OUTPUT_ROOT, iso.root);
});

test('REL-12 native REA execFile abort reports a child that is still running', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-rea-native-abort-' });
  const capture = path.join(iso.root, 'capture');
  await mkdir(capture, { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), '{"status":"complete"}\n');
  const controller = new AbortController();
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options, callback });
    options.signal?.addEventListener('abort', () => {
      const error = new Error('synthetic abort before exit');
      error.code = 'ABORT_ERR';
      callback(error, '', '');
    }, { once: true });
    return child;
  };
  const tools = createReaTools({
    root: iso.root,
    env: iso.spawnEnv({
      HERMES_BROWSER_INPUT_ROOT: iso.root,
      HERMES_BROWSER_OUTPUT_ROOT: iso.root,
    }),
    cwd: iso.root,
    inputRoots: [iso.root],
    outputRoots: [iso.root],
    execFileImpl,
  });
  const pending = tools.plan({ capture_dir: capture }, { signal: controller.signal });
  await waitFor(() => calls.length === 1, 2000);
  controller.abort();
  const error = await Promise.race([
    pending.then(() => null, (caught) => caught),
    new Promise((resolve) => setTimeout(() => resolve(null), 500)),
  ]);
  assert.ok(error instanceof Error, 'the native child call rejects on abort');
  assert.match(error.message, /abort/i);
  assert.equal(error.stillRunning, true, 'abort before the exit event must not be reported as confirmed termination');
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  await pending.catch(() => {});
});

test('REL-12 tracer start/stop/status receive signals and dispose is composed', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-tracer-composition-' });
  const broker = brokerFixture();
  const calls = [];
  const disposalCalls = [];
  const tracer = {
    async start(args) { calls.push({ method: 'start', args }); return { active: true }; },
    async stop(args) { calls.push({ method: 'stop', args }); return { active: false }; },
    async status(args) { calls.push({ method: 'status', args }); return { active: false }; },
    async dispose(args) { disposalCalls.push(args); },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit: false,
    tracer,
    remoteConfig: { endpoint: 'http://127.0.0.1:1', credential: CREDENTIAL },
  })));
  const controller = new AbortController();

  await tools.get('browser_trace').handler({ action: 'start', tab_id: 1 }, { signal: controller.signal });
  await tools.get('browser_trace').handler({ action: 'stop', tab_id: 1 }, { signal: controller.signal });
  await tools.get('browser_trace').handler({ action: 'status', tab_id: 1 }, { signal: controller.signal });
  assert.deepEqual(calls.map((call) => call.method), ['start', 'stop', 'status']);
  assert.ok(calls.every((call) => call.args.signal === controller.signal), 'every tracer call site forwards the MCP signal');

  await tools.dispose('rel12_test', { signal: controller.signal });
  assert.equal(disposalCalls.length, 1, 'consumer disposal includes the tracer exactly once');
  assert.deepEqual(disposalCalls[0], { reason: 'rel12_test', signal: controller.signal });
});

test('REL-12 storage page sessions and commands receive the MCP signal', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-storage-session-signal-' });
  const broker = brokerFixture();
  const sessions = [];
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit: false,
    remoteConfig: { endpoint: 'http://127.0.0.1:1', credential: CREDENTIAL },
    openPageSession: async (options) => {
      const session = {
        options,
        sent: [],
        async send(method, params, sendOptions) {
          this.sent.push({ method, params, options: sendOptions });
          return method === 'Storage.getUsageAndQuota' ? { usage: 1, quota: 2 } : {};
        },
        close() {},
      };
      sessions.push(session);
      return session;
    },
  })));
  const controller = new AbortController();
  await tools.get('browser_storage').handler({
    action: 'clear',
    tab_id: 1,
    origin: 'https://example.test',
    confirm: true,
  }, { signal: controller.signal });
  await tools.get('browser_storage').handler({
    action: 'quota',
    tab_id: 1,
    origin: 'https://example.test',
  }, { signal: controller.signal });

  assert.equal(sessions.length, 2);
  for (const session of sessions) {
    assert.equal(session.options.signal, controller.signal);
    assert.equal(session.sent.length, 1);
    assert.equal(session.sent[0].options.signal, controller.signal);
  }
});

test('REL-12 browser_tab_groups save requires and forwards confirm:true before attachment preflight', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-tab-group-confirm-' });
  const broker = brokerFixture(() => Promise.resolve({ saved_id: 'group-1' }));
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  await assert.rejects(
    tools.get('browser_tab_groups').handler({ action: 'save', tab_id: 1 }),
    /confirm: true/i,
  );
  assert.equal(broker.calls.length, 0, 'missing confirmation fails before inventory or save side effects');

  await tools.get('browser_tab_groups').handler({ action: 'save', tab_id: 1, confirm: true });
  const save = broker.calls.find((call) => call.method === 'browser.tab_groups');
  assert.ok(save);
  assert.equal(save.params.confirm, true);
});

test('SEC-09 tab group save requires an explicit tab when attached tabs are ambiguous', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec09-tab-group-explicit-' });
  const inventory = [
    { ...tab(1), selected: false },
    { ...tab(2), selected: false },
  ];
  const calls = [];
  const broker = {
    agentTabIds: new Set([1, 2]),
    status: () => ({ connected: true, attachedTabs: inventory }),
    request(method, params = {}, timeoutMs, options) {
      calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return Promise.resolve(inventory);
      return Promise.resolve({ saved_id: 'group-1' });
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));

  await assert.rejects(
    tools.get('browser_tab_groups').handler({ action: 'save', group_id: 5, confirm: true }),
    /Multiple tabs are attached and none is selected/i,
  );
  assert.equal(calls.some((call) => call.method === 'browser.tab_groups'), false, 'ambiguous save must fail before the broker write');

  await tools.get('browser_tab_groups').handler({ action: 'save', group_id: 5, tab_id: 2, confirm: true });
  const save = calls.find((call) => call.method === 'browser.tab_groups');
  assert.ok(save, 'an explicit attached tab disambiguates the save');
  assert.equal(save.params.tab_id, 2);
  assert.equal(save.params.group_id, 5);
  assert.equal(save.params.confirm, true);
});

test('REL-12 watcher startup forwards its AbortSignal to the event-stream request', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-watch-signal-' });
  const controller = new AbortController();
  const emitter = new EventEmitter();
  const calls = [];
  const broker = {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    request(method, params = {}, timeoutMs, options) {
      calls.push({ method, params, timeoutMs, options });
      return Promise.resolve({ ok: true });
    },
  };
  const manager = createWatcherManager({ broker, outputRoot: iso.root, allowedRoots: [iso.root] });
  t.after(() => manager.dispose('rel12_test'));

  const started = await manager.start({ tab_id: 1, mode: 'events', persist: false, signal: controller.signal });
  assert.equal(started.status, 'running');
  const start = calls.find((call) => call.method === 'browser.watch.events_start');
  assert.equal(start?.options?.signal, controller.signal);
  await manager.stop(started.watcher_id);
});

test('REL-12 REA handoff indexing honors a pre-aborted caller signal', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-rea-index-abort-' });
  const capture = path.join(iso.root, 'capture');
  await mkdir(capture, { recursive: true });
  await writeFile(path.join(capture, 'manifest.json'), '{"status":"complete"}\n');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    createHandoffIndex({
      captureDir: capture,
      env: iso.spawnEnv({
        HERMES_BROWSER_INPUT_ROOT: iso.root,
        HERMES_BROWSER_OUTPUT_ROOT: iso.root,
      }),
      cwd: iso.root,
      inputRoots: [iso.root],
      outputRoots: [iso.root],
      signal: controller.signal,
    }),
    /abort/i,
  );
});

test('REL-12 scheduler cancellation aborts the active nested broker request', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-scheduler-abort-' });
  const gate = deferred();
  const started = deferred();
  let requestSignal = null;
  const broker = brokerFixture((call) => {
    if (call.method !== 'browser.press') return Promise.resolve({ ok: true });
    requestSignal = call.options?.signal ?? null;
    started.resolve();
    return new Promise((resolve, reject) => {
      gate.promise.then(resolve, reject);
      requestSignal?.addEventListener('abort', () => {
        reject(requestSignal.reason ?? new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  const schedule = (args, context) => tools.get('browser_schedule').handler(args, context);
  let created;
  try {
    created = await schedule({
      action: 'create',
      tab_id: 1,
      delay_ms: 0,
      confirm: true,
      steps: [{ action: 'browser_press', params: { key: 'Enter' } }],
    });
    await Promise.race([
      started.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('scheduled request did not start')), 500)),
    ]);
    const cancelled = await schedule({ action: 'cancel', job_id: created.job_id, confirm: true });
    assert.equal(cancelled.cancel_requested, true);
    assert.ok(requestSignal instanceof AbortSignal, 'the scheduled nested request receives a cancellation signal');
    assert.equal(requestSignal.aborted, true, 'cancelling the job aborts its active transport request');
  } finally {
    gate.resolve({ ok: true });
  }
});

test('REL-12 browser-remote discovery aborts with the caller signal', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rel12-remote-abort-' });
  const controller = new AbortController();
  let discoverySignal = null;
  const fetchImpl = async (url, options = {}) => {
    if (url.endsWith(CDP_BROKER_PROOF_PATH)) {
      return {
        ok: true,
        headers: new Headers({ [CDP_BROKER_HEADER]: CDP_BROKER_VERSION }),
        json: async () => cdpBrokerProofBody(),
      };
    }
    if (url.endsWith('/json/version')) {
      discoverySignal = options.signal;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('late synthetic discovery')), 180);
        options.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(options.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    }
    throw new Error(`unexpected synthetic fetch: ${url}`);
  };
  const pending = callBrowserCdp('Browser.getVersion', {}, {
    endpoint: 'http://127.0.0.1:1',
    credential: CREDENTIAL,
    fetchImpl,
    signal: controller.signal,
    timeoutMs: 1000,
  });
  await waitFor(() => discoverySignal !== null);
  controller.abort();
  const outcome = await Promise.race([
    pending.then((value) => ({ value }), (error) => ({ error })),
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 80)),
  ]);
  try {
    assert.equal(outcome.timeout, undefined, 'caller abort must not wait for the discovery timeout');
    assert.ok(outcome.error, 'the aborted CDP call rejects');
    assert.match(outcome.error.message, /abort/i);
    assert.equal(discoverySignal.aborted, true, 'the discovery fetch receives the linked abort signal');
  } finally {
    controller.abort();
    await pending.catch(() => {});
  }
});

test('REL-12 aborting a sent CDP command is honest about browser-side execution', async (t) => {
  registerIsolation(t, { prefix: 'hermes-rel12-remote-request-abort-' });
  const controller = new AbortController();
  const fetchImpl = async (url) => {
    if (url.endsWith(CDP_BROKER_PROOF_PATH)) {
      return {
        ok: true,
        headers: new Headers({ [CDP_BROKER_HEADER]: CDP_BROKER_VERSION }),
        json: async () => cdpBrokerProofBody(),
      };
    }
    return {
      ok: true,
      json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser' }),
    };
  };
  class Socket extends EventEmitter {
    protocol = CDP_BROKER_PROTOCOL;
    sent = [];
    terminated = false;
    send(raw) { this.sent.push(JSON.parse(raw.toString())); }
    terminate() {
      this.terminated = true;
      this.emit('close');
    }
    close() { this.emit('close'); }
  }
  const socket = new Socket();
  const pending = callBrowserCdp('Browser.getVersion', {}, {
    endpoint: 'http://127.0.0.1:1',
    credential: CREDENTIAL,
    fetchImpl,
    webSocketFactory: async () => {
      setTimeout(() => socket.emit('open'), 0);
      return socket;
    },
    signal: controller.signal,
    timeoutMs: 1000,
  });
  await waitFor(() => socket.sent.length === 1);
  controller.abort();
  const error = await Promise.race([
    pending.then(() => null, (caught) => caught),
    new Promise((resolve) => setTimeout(() => resolve(null), 100)),
  ]);
  assert.ok(error instanceof Error, 'the sent command rejects on abort');
  assert.match(error.message, /abort/i);
  assert.equal(error.stillRunning, true, 'a sent CDP command may still execute browser-side');
  assert.equal(socket.terminated, true, 'the local socket is terminated');
});

test('REL-12 coded ABORT_ERR remains fatal instead of becoming a partial capture', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-capture-coded-abort-' });
  const controller = new AbortController();
  const cancellation = Object.assign(new Error('synthetic capture cancellation'), { code: 'ABORT_ERR' });
  const broker = {
    request(method) {
      if (method === 'browser.network.list') return Promise.reject(cancellation);
      return Promise.resolve({ method });
    },
  };

  await assert.rejects(
    captureCase({
      broker,
      tabId: 1,
      outputDir: path.join(iso.root, 'capture'),
      roots: [iso.root],
      cwd: iso.root,
      signal: controller.signal,
      options: {
        includes: { network: true, console: false, dom: false, frames: false, scripts: false, screenshots: false },
      },
    }),
    (error) => {
      assert.equal(error, cancellation, 'the coded cancellation keeps its identity');
      assert.equal(error.code, 'ABORT_ERR');
      return true;
    },
  );
});

test('REL-12 coded watcher cancellation keeps its ABORT_ERR identity', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-watch-coded-abort-' });
  const emitter = new EventEmitter();
  const controller = new AbortController();
  const cancellation = Object.assign(new Error('synthetic watcher cancellation'), { code: 'ABORT_ERR' });
  const broker = {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    request(method) {
      if (method === 'browser.watch.events_start') {
        controller.abort();
        return Promise.reject(cancellation);
      }
      return Promise.resolve({ ok: true });
    },
  };
  const manager = createWatcherManager({ broker, outputRoot: iso.root, allowedRoots: [iso.root] });
  t.after(() => manager.dispose('rel12_test'));

  await assert.rejects(
    manager.start({ tab_id: 1, mode: 'events', persist: false, signal: controller.signal }),
    (error) => {
      assert.equal(error, cancellation, 'the transport cancellation is not replaced by a generic abort');
      assert.equal(error.code, 'ABORT_ERR');
      return true;
    },
  );
});

test('REL-12 explicit null keeps watcher abort cleanup outside the caller signal context', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-explicit-null-signal-' });
  const emitter = new EventEmitter();
  const controller = new AbortController();
  const calls = [];
  let abortOnPress = false;
  const broker = {
    agentTabIds: new Set([1]),
    status: () => ({ connected: true, attachedTabs: [tab()] }),
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    request(method, params = {}, timeoutMs, options) {
      calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') return Promise.resolve([tab()]);
      if (method === 'browser.press' && abortOnPress) {
        abortOnPress = false;
        // Abort from inside another public handler so the watcher cleanup runs
        // while the facade's AsyncLocalStorage caller context is still active.
        controller.abort();
      }
      return Promise.resolve({ ok: true });
    },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  const started = await tools.get('browser_watch_start').handler({
    tab_id: 1,
    mode: 'events',
    persist: false,
    confirm: true,
  }, { signal: controller.signal });
  assert.equal(started.status, 'running');

  abortOnPress = true;
  await tools.get('browser_press').handler({ tab_id: 1, key: 'Enter' }, { signal: controller.signal });
  await waitFor(() => calls.some((call) => call.method === 'browser.watch.events_stop'));
  const stop = calls.find((call) => call.method === 'browser.watch.events_stop');
  assert.equal(stop.options?.signal ?? null, null, 'internal cleanup explicitly opts out of the aborted caller signal');
  assert.notEqual(stop.options?.signal, controller.signal);
});

test('REL-12 browser_launch start forwards the MCP signal and awaits stop before rethrowing abort', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-launch-abort-cleanup-' });
  const controller = new AbortController();
  const abortError = Object.assign(new Error('synthetic launch abort'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
  const stopGate = deferred();
  let startOptions = null;
  let stopCalls = 0;
  const launcher = {
    start(options) {
      startOptions = options;
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) reject(abortError);
        else options.signal?.addEventListener('abort', () => reject(abortError), { once: true });
      });
    },
    stop() {
      stopCalls += 1;
      return stopGate.promise;
    },
    status: () => ({ running: false }),
  };
  const tools = iso.trackTools(createBrowserTools(brokerFixture(), iso.toolOptions({ audit: false, launcher })));
  const observed = tools.get('browser_launch').handler({ action: 'start', pair: false, confirm: true }, { signal: controller.signal })
    .then((value) => ({ value }), (error) => ({ error }));
  let settled = false;
  void observed.then(() => { settled = true; });
  await waitFor(() => startOptions !== null);

  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(stopCalls, 1, 'launch cancellation must enter launcher.stop()');
    assert.equal(settled, false, 'the abort must not settle before launcher.stop() settles');
  } finally {
    stopGate.resolve({ running: false, stopped: true });
  }

  const outcome = await observed;
  assert.equal(outcome.error, abortError, 'successful cleanup preserves the original cancellation');
  assert.equal(startOptions.signal, controller.signal, 'the exact MCP signal reaches BrowserLauncher.start');
  assert.equal(stopCalls, 1);
});

test('REL-12 browser_launch abort preserves unsuccessful stop state on the cancellation', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-launch-abort-still-running-' });
  const controller = new AbortController();
  const abortError = Object.assign(new Error('synthetic launch abort'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
  const stopGate = deferred();
  let startOptions = null;
  let stopCalls = 0;
  const launcher = {
    start(options) {
      startOptions = options;
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) reject(abortError);
        else options.signal?.addEventListener('abort', () => reject(abortError), { once: true });
      });
    },
    stop() {
      stopCalls += 1;
      return stopGate.promise;
    },
    status: () => ({ running: true }),
  };
  const tools = iso.trackTools(createBrowserTools(brokerFixture(), iso.toolOptions({ audit: false, launcher })));
  const observed = tools.get('browser_launch').handler({ action: 'start', pair: false, confirm: true }, { signal: controller.signal })
    .then((value) => ({ value }), (error) => ({ error }));
  await waitFor(() => startOptions !== null);

  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(stopCalls, 1, 'the cancellation cleanup must be awaited');
  } finally {
    stopGate.resolve({ running: true, stopped: false });
  }

  const outcome = await observed;
  assert.ok(outcome.error, 'cancellation must remain an error, not a clean launch result');
  assert.equal(outcome.error.name, 'AbortError');
  assert.equal(outcome.error.code, 'ABORT_ERR');
  assert.equal(outcome.error.running, true);
  assert.equal(outcome.error.stopped, false);
  assert.equal(outcome.error.stillRunning, true);
  assert.match(outcome.error.message, /running:true.*stopped:false/i);
});

test('REL-12 browser_launch stop awaits and preserves actual-exit state', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-rel12-launch-stop-running-' });
  const stopGates = [deferred(), deferred()];
  let stopCalls = 0;
  const launcher = {
    start: () => Promise.reject(new Error('unexpected synthetic start')),
    stop() {
      stopCalls += 1;
      return stopGates[stopCalls - 1].promise;
    },
    // Deliberately stale/less precise than stop(): retained current state does
    // not prove that the OS child is alive after an actual-exit-aware stop.
    status: () => ({ running: true }),
  };
  const tools = iso.trackTools(createBrowserTools(brokerFixture(), iso.toolOptions({ audit: false, launcher })));
  const observed = tools.get('browser_launch').handler({ action: 'stop', confirm: true })
    .then((value) => ({ value }), (error) => ({ error }));
  let settled = false;
  void observed.then(() => { settled = true; });

  await waitFor(() => stopCalls === 1);
  assert.equal(settled, false, 'explicit stop must await actual-exit-aware launcher.stop()');
  stopGates[0].resolve({ running: true, stopped: false });

  const outcome = await observed;
  assert.deepEqual(outcome.value, { running: true, stopped: false, stillRunning: true });
  assert.equal(outcome.error, undefined);

  const postExitObserved = tools.get('browser_launch').handler({ action: 'stop', confirm: true })
    .then((value) => ({ value }), (error) => ({ error }));
  await waitFor(() => stopCalls === 2);
  stopGates[1].resolve({ running: false, stopped: false });
  const postExit = await postExitObserved;
  assert.deepEqual(
    postExit.value,
    { running: false, stopped: false },
    'post-exit cleanup failure must not be rewritten as a live process from status()',
  );
});
