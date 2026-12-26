import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmulationHandler } from '../extension/emulation.mjs';
import { redactUrl } from '../extension/helpers.mjs';
import { redactTitleText } from '../extension/metadata-policy.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

const rawUrl = 'https://app.example.test/path?token=secret-token-1234&safe=1';
const rawTitle = 'Synthetic title secret-token-1234';

function directFixture() {
  const calls = [];
  const errors = {};
  let metricsResult = {};
  let attachedTarget = 'TARGET-7';
  let resolvedTarget = 'TARGET-RESOLVED';
  let resolveError = null;
  let tabError = null;
  let resolveCalls = 0;
  const handler = createEmulationHandler({
    sendCommand: async (tabId, method, params) => {
      calls.push({ tabId, method, params });
      if (errors[method]) throw errors[method];
      if (method === 'Emulation.setDeviceMetricsOverride') return metricsResult;
      return {};
    },
    getTab: async () => {
      if (tabError) throw tabError;
      return { url: rawUrl, title: rawTitle };
    },
    getAttachedTargetId: () => attachedTarget,
    resolveTargetId: async () => {
      resolveCalls += 1;
      if (resolveError) throw resolveError;
      return resolvedTarget;
    },
    redactUrl,
    redactTitleText,
  });
  return {
    handler,
    calls,
    errors,
    setMetricsResult(value) { metricsResult = value; },
    setAttachedTarget(value) { attachedTarget = value; },
    setResolvedTarget(value) { resolvedTarget = value; },
    setResolveError(value) { resolveError = value; },
    setTabError(value) { tabError = value; },
    get resolveCalls() { return resolveCalls; },
  };
}

test('MAIN-01 emulation MV3 handler preserves CDP normalization, results, and spread order', async () => {
  const f = directFixture();
  f.setMetricsResult({ cdp_field: 'preserved' });
  const result = await f.handler.emulate(7, {
    width: 420.4,
    height: 900.6,
    device_scale_factor: 99,
    mobile: 1,
    screen_width: 0,
    screen_height: 20000,
    position: { x: '4', y: '5' },
    touch: true,
    max_touch_points: 99,
    user_agent: 'HermesEmulation/1.0',
    accept_language: 'fr-FR,fr;q=0.9',
    platform: 'Linux armv8l',
    locale: 'fr-FR',
    timezone: 'Europe/Paris',
    geolocation: { latitude: 48.8584, longitude: 2.2945 },
    script_execution: false,
    idle: { active: false, screen_unlocked: false },
    features: { webrtc: true, webgpu: true, webxr: true },
  });

  assert.deepEqual(f.calls.map((call) => call.method), [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setTouchEmulationEnabled',
    'Emulation.setUserAgentOverride',
    'Emulation.setLocaleOverride',
    'Emulation.setTimezoneOverride',
    'Emulation.setGeolocationOverride',
    'Emulation.setScriptExecutionDisabled',
    'Emulation.setIdleOverride',
  ]);
  assert.deepEqual(f.calls[0].params, {
    width: 420,
    height: 901,
    deviceScaleFactor: 8,
    mobile: true,
    screenWidth: 1,
    screenHeight: 10000,
    position: { x: 4, y: 5 },
  });
  assert.deepEqual(f.calls[1].params, { enabled: true, maxTouchPoints: 20 });
  assert.deepEqual(f.calls[2].params, {
    userAgent: 'HermesEmulation/1.0',
    acceptLanguage: 'fr-FR,fr;q=0.9',
    platform: 'Linux armv8l',
  });
  assert.deepEqual(f.calls[5].params, { latitude: 48.8584, longitude: 2.2945, accuracy: 0 });
  assert.deepEqual(f.calls[6].params, { value: true });
  assert.deepEqual(f.calls[7].params, { isUserActive: false, isScreenUnlocked: false });
  assert.equal(result.tab_id, 7);
  assert.equal(result.target_id, 'TARGET-7');
  assert.equal(result.url, redactUrl(rawUrl).slice(0, 2000));
  assert.equal(result.title, redactTitleText(rawTitle, 300));
  assert.equal(result.cdp_field, 'preserved');
  assert.equal(result.emulated.width, 420);
  assert.equal(result.emulated.height, 901);
  assert.equal(result.emulated.touch, true);
  assert.equal(result.emulated.user_agent, 'HermesEmulation/1.0');
  assert.equal(result.emulated.locale, 'fr-FR');
  assert.equal(result.emulated.timezone, 'Europe/Paris');
  assert.deepEqual(result.emulated.geolocation, { latitude: 48.8584, longitude: 2.2945, accuracy: 0 });
  assert.equal(result.emulated.script_execution, false);
  assert.deepEqual(result.emulated.idle, { active: false, screen_unlocked: false });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /WebRTC\/WebGPU\/WebXR/);
  assert.match(result.warnings[0], /webrtc, webgpu, webxr/);

  f.setMetricsResult({ tab_id: 999, emulated: { override: true }, warnings: ['override'], cdp_field: 7 });
  const overridden = await f.handler.emulate(7, { width: 100 });
  assert.equal(overridden.tab_id, 999);
  assert.deepEqual(overridden.emulated, { override: true });
  assert.deepEqual(overridden.warnings, ['override']);
  assert.equal(overridden.cdp_field, 7);
});

test('MAIN-01 emulation MV3 handler preserves trusted-client warnings and fatal errors', async () => {
  const f = directFixture();
  for (const method of [
    'Emulation.setLocaleOverride',
    'Emulation.setTimezoneOverride',
    'Emulation.setGeolocationOverride',
    'Emulation.setIdleOverride',
  ]) f.errors[method] = new Error('trusted clients required');

  const restricted = await f.handler.emulate(7, {
    locale: 'fr-FR',
    accept_language: 'fr-FR',
    timezone: 'Europe/Paris',
    geolocation: { latitude: 1, longitude: 2, accuracy: 3 },
    idle: { active: false, screen_unlocked: false },
    features: { webrtc: true },
  });
  assert.equal(restricted.warnings.length, 5);
  assert.match(restricted.warnings[0], /Locale override is not available/);
  assert.match(restricted.warnings[1], /Timezone override is not available/);
  assert.match(restricted.warnings[2], /Geolocation override is not available/);
  assert.match(restricted.warnings[3], /Idle override is not available/);
  assert.match(restricted.warnings[4], /WebRTC\/WebGPU\/WebXR/);
  assert.equal(restricted.emulated.locale, 'fr-FR', 'accept_language retains the original locale fallback');
  assert.equal(restricted.emulated.timezone, undefined);
  assert.equal(restricted.emulated.geolocation, undefined);
  assert.deepEqual(restricted.emulated.idle, { active: false, screen_unlocked: false }, 'idle retains its original reported-value behavior after a trusted-client refusal');

  f.calls.length = 0;
  const fatal = new Error('synthetic fatal locale failure');
  f.errors['Emulation.setLocaleOverride'] = fatal;
  await assert.rejects(
    f.handler.emulate(7, { locale: 'fr-FR', timezone: 'Europe/Paris' }),
    (error) => error === fatal,
  );
  assert.equal(f.calls.some((call) => call.method === 'Emulation.setTimezoneOverride'), false, 'a fatal error stops later CDP side effects');

  f.calls.length = 0;
  await assert.rejects(f.handler.emulate(7, { touch: false }), /browser_emulate requires an emulation option/);
  assert.equal(f.calls.length, 0, 'the original hasEmulation guard runs before CDP');
});

test('MAIN-01 emulation MV3 clear preserves operation order and trusted-client omissions', async () => {
  const f = directFixture();
  const cleared = await f.handler.clearEmulation(7);
  assert.deepEqual(f.calls.map((call) => call.method), [
    'Emulation.clearDeviceMetricsOverride',
    'Emulation.setTouchEmulationEnabled',
    'Emulation.setScriptExecutionDisabled',
    'Emulation.clearIdleOverride',
    'Emulation.clearGeolocationOverride',
    'Emulation.setLocaleOverride',
    'Emulation.setTimezoneOverride',
    'Emulation.setUserAgentOverride',
  ]);
  assert.deepEqual(f.calls[1].params, { enabled: false });
  assert.deepEqual(f.calls[2].params, { value: false });
  assert.deepEqual(f.calls[5].params, { locale: '' });
  assert.deepEqual(f.calls[6].params, { timezoneId: '' });
  assert.deepEqual(f.calls[7].params, { userAgent: '', acceptLanguage: '', platform: '' });
  assert.deepEqual(cleared, {
    tab_id: 7,
    cleared: true,
    cleared_items: ['metrics', 'touch', 'script_execution', 'idle', 'geolocation', 'locale', 'timezone', 'user_agent'],
  });

  for (const method of [
    'Emulation.clearIdleOverride',
    'Emulation.clearGeolocationOverride',
    'Emulation.setLocaleOverride',
    'Emulation.setTimezoneOverride',
  ]) f.errors[method] = new Error('trusted clients required');
  f.calls.length = 0;
  const restricted = await f.handler.clearEmulation(7);
  assert.equal(f.calls.length, 8, 'trusted-client clear failures remain best-effort');
  assert.deepEqual(restricted, {
    tab_id: 7,
    cleared: true,
    cleared_items: ['metrics', 'touch', 'script_execution', 'user_agent'],
  });

  f.calls.length = 0;
  const fatal = new Error('synthetic fatal geolocation clear');
  f.errors['Emulation.clearGeolocationOverride'] = fatal;
  await assert.rejects(f.handler.clearEmulation(7), (error) => error === fatal);
  assert.equal(f.calls.some((call) => call.method === 'Emulation.setLocaleOverride'), false);
  assert.equal(f.calls.some((call) => call.method === 'Emulation.setUserAgentOverride'), false);
});

test('MAIN-01 emulation MV3 handler preserves target fallback and closed-tab behavior', async () => {
  const f = directFixture();
  f.setAttachedTarget(null);
  f.setResolvedTarget('TARGET-FALLBACK');
  const resolved = await f.handler.emulate(7, { width: 100 });
  assert.equal(resolved.target_id, 'TARGET-FALLBACK');
  assert.equal(f.resolveCalls, 1);

  f.setResolveError(new Error('synthetic missing target'));
  const missing = await f.handler.emulate(7, { width: 100 });
  assert.equal(missing.target_id, null, 'target resolution failure never guesses an identity');

  f.setTabError(new Error('synthetic closed tab'));
  const closed = await f.handler.emulate(7, { width: 100 });
  assert.equal('url' in closed, false);
  assert.equal('title' in closed, false);
  assert.equal(closed.emulated.width, 100, 'tab metadata failure does not invalidate applied emulation');
});

test('MAIN-01 real extension dispatch uses the extracted emulation handler and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('emulation.mjs'), true);
  const env = await loadBackground({ tabs: [{ id: 1, url: rawUrl, title: rawTitle }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const result = await env.request('browser.emulate', {
    tab_id: 1,
    width: 420,
    height: 900,
    touch: true,
    user_agent: 'HermesEmulation/1.0',
    script_execution: false,
    features: { webrtc: true },
  });
  assert.equal(result.target_id, 'TARGET_1');
  assert.equal(result.url, redactUrl(rawUrl).slice(0, 2000));
  assert.equal(result.title, redactTitleText(rawTitle, 300));
  assert.equal(result.emulated.width, 420);
  assert.equal(result.emulated.height, 900);
  assert.equal(result.emulated.touch, true);
  assert.equal(result.emulated.user_agent, 'HermesEmulation/1.0');
  assert.equal(result.emulated.script_execution, false);
  assert.match(result.warnings.join(' '), /WebRTC\/WebGPU\/WebXR/);
  const metrics = env.state.commands.find((command) => command.method === 'Emulation.setDeviceMetricsOverride');
  assert.deepEqual(metrics.params, { width: 420, height: 900 });
  const touch = env.state.commands.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
  assert.deepEqual(touch.params, { enabled: true, maxTouchPoints: 5 });
  const script = env.state.commands.find((command) => command.method === 'Emulation.setScriptExecutionDisabled');
  assert.deepEqual(script.params, { value: true });

  const cleared = await env.request('browser.clear_emulation', { tab_id: 1 });
  assert.deepEqual(cleared, {
    tab_id: 1,
    cleared: true,
    cleared_items: ['metrics', 'touch', 'script_execution', 'idle', 'geolocation', 'locale', 'timezone', 'user_agent'],
  });
});

test('MAIN-01 emulation production adapter preserves omitted and empty CDP arguments', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: rawUrl, title: rawTitle }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const originalSendCommand = env.chrome.debugger.sendCommand;
  const transportCalls = [];
  env.chrome.debugger.sendCommand = function (...args) {
    transportCalls.push({ method: args[1], argumentCount: args.length, params: args[2] });
    return originalSendCommand.apply(this, args);
  };

  await env.request('browser.emulate', { tab_id: 1, idle: {} });
  const idle = transportCalls.find((call) => call.method === 'Emulation.setIdleOverride');
  assert.ok(idle, 'an empty idle override still reaches CDP');
  assert.equal(idle.argumentCount, 3, 'an explicit empty object must not be confused with an omitted argument');
  assert.deepEqual(idle.params, {});

  transportCalls.length = 0;
  await env.request('browser.clear_emulation', { tab_id: 1 });
  for (const method of [
    'Emulation.clearDeviceMetricsOverride',
    'Emulation.clearIdleOverride',
    'Emulation.clearGeolocationOverride',
  ]) {
    const call = transportCalls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the production adapter`);
    assert.equal(call.argumentCount, 2, `${method} omits Chrome's optional params argument`);
    assert.equal(call.params, undefined);
  }
  for (const method of [
    'Emulation.setTouchEmulationEnabled',
    'Emulation.setScriptExecutionDisabled',
    'Emulation.setLocaleOverride',
    'Emulation.setTimezoneOverride',
    'Emulation.setUserAgentOverride',
  ]) {
    const call = transportCalls.find((entry) => entry.method === method);
    assert.ok(call, `${method} reached the production adapter`);
    assert.equal(call.argumentCount, 3, `${method} passes its explicit params object`);
  }
});
