import assert from 'node:assert/strict';
import test from 'node:test';
import { createPairingToolDefinitions } from '../src/pairing-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { LOCAL_TOKEN_PATH_PLACEHOLDER } from '../extension/metadata-policy.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const ROTATE_INSTRUCTIONS = 'The token file is rotated. The running server keeps its existing handshake identity until restart. Restart the Hermes MCP server/Hermes before using the new token; browser_pair reads the current token file.';
const PAIR_INSTRUCTIONS = 'Paste this token only into the Hermes Browser extension options (Details → Extension options). Never share it or commit it.';

function pairingFixture(overrides = {}) {
  const loadTokenCalls = [];
  const loadToken = overrides.loadToken ?? ((...args) => { loadTokenCalls.push(args); return 'sentinel-token'; });
  const settings = overrides.settings ?? { env: {}, homeDirectory: overrides.homeDirectory ?? '/tmp/hermes-pairing-fixture' };
  const definitions = createPairingToolDefinitions({ settings, browserAction, loadToken });
  const byName = new Map(definitions);
  return { loadTokenCalls, loadToken, settings, definitions, byName };
}

test('MAIN-01 pairing slice preserves factory validation, annotations, and handler branches', async (t) => {
  const loadToken = () => 'x';
  assert.throws(() => createPairingToolDefinitions({}), /settings is required/);
  assert.throws(() => createPairingToolDefinitions({ settings: {} }), /browserAction is required/);
  assert.throws(() => createPairingToolDefinitions({ settings: {}, browserAction }), /loadToken is required/);

  const { definitions, byName } = pairingFixture();
  assert.deepEqual(definitions.map(([name]) => name), ['browser_rotate_token', 'browser_pair']);
  assert.equal(expectedTools.indexOf('browser_rotate_token'), 2);
  assert.equal(expectedTools.indexOf('browser_pair'), 3);
  // Annotations are INLINE objects in the source (not the shared consts):
  // rotate_token spreads browserAction with overrides; pair is a plain literal
  // whose idempotentHint differs from the readOnly const.
  assert.deepEqual(byName.get('browser_rotate_token').annotations, {
    ...browserAction, destructiveHint: true, idempotentHint: false, openWorldHint: false,
  });
  assert.deepEqual(byName.get('browser_pair').annotations, {
    readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  });
  assert.deepEqual(byName.get('browser_rotate_token').inputSchema, {});
  assert.deepEqual(byName.get('browser_pair').inputSchema, {});

  // rotate handler: real rotatePairingToken against a synthetic home directory.
  {
    const iso = registerIsolation(t, { prefix: 'hermes-main01-pairing-rotate-' });
    const { byName: b } = pairingFixture({ settings: { env: {}, homeDirectory: iso.homeDirectory } });
    const first = await b.get('browser_rotate_token').handler({});
    assert.deepEqual(first, {
      rotated: true,
      tokenPath: LOCAL_TOKEN_PATH_PLACEHOLDER,
      directoryCreated: true,
      directoryPermissionsNormalized: false,
      instructions: ROTATE_INSTRUCTIONS,
    });
    const second = await b.get('browser_rotate_token').handler({});
    assert.equal(second.directoryCreated, false, 'second rotation reuses the existing directory');
    assert.equal(second.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);
  }
  // rotate handler: env token set → rotatePairingToken error propagates.
  {
    const { byName: b } = pairingFixture({ settings: { env: { HERMES_BROWSER_TOKEN: 'set' }, homeDirectory: '/tmp/x' } });
    await assert.rejects(
      () => b.get('browser_rotate_token').handler({}),
      /Cannot rotate while HERMES_BROWSER_TOKEN is set/,
    );
  }
  // pair handler: loadToken dep result mapped with the placeholder path.
  {
    const { byName: b, loadTokenCalls } = pairingFixture();
    const result = await b.get('browser_pair').handler({});
    assert.deepEqual(result, {
      token: 'sentinel-token',
      tokenPath: LOCAL_TOKEN_PATH_PLACEHOLDER,
      instructions: PAIR_INSTRUCTIONS,
    });
    assert.equal(loadTokenCalls.length, 1, 'loadToken called exactly once');
    assert.deepEqual(loadTokenCalls[0], [], 'loadToken called with NO arguments (review-28 closure)');
  }
});

// ---------------------------------------------------------------------------
// Composition through createBrowserTools (outermost SEC-13 wrapper included)
// ---------------------------------------------------------------------------

test('MAIN-01 pairing composition preserves 107 slots, positions, gates, and real token store behavior', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-pairing-composed-' });
  const broker = { status: () => ({ connected: false, attachedTabs: [] }), request: async (m, p) => ({ ok: true, echo: m }) };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({ audit: false })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(2, 4), ['browser_rotate_token', 'browser_pair']);
  const rotate = tools.get('browser_rotate_token').handler;
  const pair = tools.get('browser_pair').handler;

  // SEC-13 wrapper gates without confirm (no action part; details carry
  // confirm_required only).
  await assert.rejects(
    rotate({}),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_rotate_token requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
      && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true }),
  );
  await assert.rejects(
    pair({}),
    (error) => error?.code === 'CONFIRM_REQUIRED'
      && error.message === 'browser_pair requires confirm: true before real execution; dry_run may be used for a side-effect-free plan.'
      && JSON.stringify(error.details) === JSON.stringify({ confirm_required: true }),
  );

  // dry_run plans are side-effect-free: a subsequent real rotation still
  // reports directoryCreated:true (the plan created nothing).
  const rotatePlan = await rotate({ confirm: true, dry_run: true });
  assert.equal(rotatePlan.dry_run, true);
  assert.equal(rotatePlan.tool, 'browser_rotate_token');
  assert.equal(rotatePlan.confirm_required, true);
  const pairPlan = await pair({ confirm: true, dry_run: true });
  assert.equal(pairPlan.dry_run, true);
  assert.equal(pairPlan.tool, 'browser_pair');
  const rotated = await rotate({ confirm: true });
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);
  assert.equal(rotated.directoryCreated, true, 'dry_run created nothing; the real rotation creates the directory');
  assert.equal(rotated.instructions, ROTATE_INSTRUCTIONS);

  // Confirmed pair reads/creates the real token store on synthetic state:
  // 64-char token, stable across calls, path-free placeholder.
  const first = await pair({ confirm: true });
  assert.equal(typeof first.token, 'string');
  assert.equal(first.token.length, 64);
  assert.equal(first.tokenPath, LOCAL_TOKEN_PATH_PLACEHOLDER);
  assert.equal(first.instructions, PAIR_INSTRUCTIONS);
  const second = await pair({ confirm: true });
  assert.equal(second.token, first.token, 'the token store is stable across calls');
});
