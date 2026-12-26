import assert from 'node:assert/strict';
import test from 'node:test';
import { createPageQueryHandler } from '../extension/page-query.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { isSensitiveField, redactUrl } from '../extension/helpers.mjs';

// Lot 5 slice 5.2 — inspection-query domain: the inline snapshot/frames/find/
// accessibility_snapshot switch cases and their helper functions (pageSnapshot,
// flattenFrames, frameList, pageFind, accessibilitySnapshot) move into the new
// extension/page-query.mjs module (createPageQueryHandler), composed back as
// thin delegations. RED before extraction: the module does not exist yet, so
// this file fails to load with ERR_MODULE_NOT_FOUND.

function directFixture({ page = null, frameTree = null, axNodes = null, frameInfo = null, evaluateResult = undefined } = {}) {
  const calls = { sendCommand: [], evaluate: [], frameTreeInfo: [] };
  const controlRefs = new Map();
  const handler = createPageQueryHandler({
    sendCommand: async (tabId, method, params) => {
      calls.sendCommand.push({ tabId, method, params });
      if (method === 'Page.getFrameTree') {
        return { frameTree: frameTree ?? { frame: { id: 'MAIN', url: 'https://app.example.test/', securityOrigin: 'https://app.example.test' }, childFrames: [] } };
      }
      if (method === 'Accessibility.getFullAXTree') return { nodes: axNodes ?? [] };
      throw new Error(`unexpected CDP method ${method}`);
    },
    evaluate: async (tabId, expression, frameId = null) => {
      calls.evaluate.push({ tabId, expression, frameId });
      if (evaluateResult !== undefined) return evaluateResult;
      return page ?? { title: 'Synthetic page', url: 'https://app.example.test/', text: 'hello world', elements: [], refs: [] };
    },
    frameTreeInfo: async (tabId, requestedFrameId = null) => {
      calls.frameTreeInfo.push({ tabId, requestedFrameId });
      return frameInfo ?? { frameId: 'MAIN', mainFrameId: 'MAIN' };
    },
    controlRefs,
    maxControls: 500,
  });
  return { calls, controlRefs, handler };
}

const PAGE = {
  title: 'Synthetic page',
  url: 'https://app.example.test/',
  text: 'hello world',
  elements: [{ index: 0, type: 'text', value: 'hello' }],
  refs: [{ ref: 'e1', index: 0, fingerprint: 'fp1', meta: { editable: true, type: 'text' } }],
};

test('L5S2 page-query module is release-allowlisted', () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('page-query.mjs'), true);
});

test('L5S2 factory requires its shared dependencies', () => {
  assert.throws(() => createPageQueryHandler({}), TypeError);
  assert.throws(() => createPageQueryHandler({}), /sendCommand is required/);
  assert.throws(() => createPageQueryHandler({ sendCommand: async () => ({}) }), /evaluate is required/);
  assert.throws(
    () => createPageQueryHandler({ sendCommand: async () => ({}), evaluate: async () => ({}) }),
    /frameTreeInfo is required/,
  );
  assert.throws(
    () => createPageQueryHandler({ sendCommand: async () => ({}), evaluate: async () => ({}), frameTreeInfo: async () => ({}) }),
    /controlRefs is required/,
  );
  assert.throws(
    () => createPageQueryHandler({ sendCommand: async () => ({}), evaluate: async () => ({}), frameTreeInfo: async () => ({}), controlRefs: new Map() }),
    /maxControls is required/,
  );
});

test('L5S2 snapshot maps the page verbatim, scopes refs, and populates controlRefs', async () => {
  const f = directFixture({ page: PAGE });
  const result = await f.handler.snapshot(1, {});
  assert.deepEqual(f.calls.frameTreeInfo[0], { tabId: 1, requestedFrameId: null });
  assert.equal(f.calls.evaluate.length, 1);
  assert.equal(f.calls.evaluate[0].tabId, 1);
  assert.equal(f.calls.evaluate[0].frameId, 'MAIN');
  assert.ok(f.calls.evaluate[0].expression.includes('500'), 'MAX_CONTROLS is embedded in the collectPage expression');
  assert.deepEqual(result, {
    tab_id: 1,
    title: 'Synthetic page',
    url: redactUrl('https://app.example.test/').slice(0, 2000),
    frame_id: 'MAIN',
    text: 'hello world',
    elements: [
      {
        index: 0,
        type: 'text',
        value: 'hello',
        ref: 'e1',
        editable: true,
        sensitive: isSensitiveField({ editable: true, type: 'text' }),
      },
    ],
  });
  const stored = f.controlRefs.get(1)?.get('e1');
  assert.deepEqual(stored, {
    index: 0,
    fingerprint: 'fp1',
    meta: { editable: true, type: 'text' },
    sensitive: isSensitiveField({ editable: true, type: 'text' }),
    frameId: 'MAIN',
    mainFrameId: 'MAIN',
    isMainFrame: true,
  });

  // param mapping from the switch case: full / frame_id / max_chars.
  const sliced = directFixture({ page: PAGE });
  const s = await sliced.handler.snapshot(1, { full: false, frame_id: 'F2', max_chars: 5 });
  assert.equal(s.text, 'hello', 'max_chars slices the text');
  assert.deepEqual(sliced.calls.frameTreeInfo[0], { tabId: 1, requestedFrameId: 'F2' });
  const full = directFixture({ page: { ...PAGE, text: 'x'.repeat(40000) } });
  const f2 = await full.handler.snapshot(1, { full: true });
  assert.equal(f2.text.length, 30000, 'full snapshots cap text at 30000 chars');

  await assert.rejects(() => directFixture({ evaluateResult: null }).handler.snapshot(1, {}), /Could not read this page\./);
});

test('L5S2 frames flattens the frame tree verbatim with bounds and redaction', async () => {
  const frameTree = {
    frame: { id: 'MAIN', name: 'main', url: 'https://app.example.test/', securityOrigin: 'https://app.example.test' },
    childFrames: [
      {
        frame: { id: 'F2', name: 'n'.repeat(300), url: 'https://user:pass@sub.example.test/x?token=secret123', securityOrigin: 'o'.repeat(400) },
        childFrames: [],
      },
    ],
  };
  const f = directFixture({ frameTree });
  const rows = await f.handler.frames(1);
  assert.deepEqual(f.calls.sendCommand[0], { tabId: 1, method: 'Page.getFrameTree', params: undefined });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    id: 'MAIN',
    parent_id: null,
    name: 'main',
    url: redactUrl('https://app.example.test/').slice(0, 2000),
    security_origin: 'https://app.example.test',
  });
  assert.equal(rows[1].id, 'F2');
  assert.equal(rows[1].parent_id, 'MAIN');
  assert.equal(rows[1].name.length, 200, 'frame name slices at 200');
  assert.equal(rows[1].url, redactUrl('https://user:pass@sub.example.test/x?token=secret123').slice(0, 2000));
  assert.equal(rows[1].url.includes('user:pass'), false, 'credentials never leak');
  assert.equal(rows[1].security_origin.length, 300, 'security_origin slices at 300');

  // depth bound: MAX_FRAME_DEPTH = 10 stops deep nesting.
  let deep = { frame: { id: 'L0', url: 'https://app.example.test/' }, childFrames: [] };
  let cursor = deep;
  for (let i = 1; i <= 15; i += 1) {
    const child = { frame: { id: `L${i}`, url: 'https://app.example.test/' }, childFrames: [] };
    cursor.childFrames = [child];
    cursor = child;
  }
  const deepRows = await directFixture({ frameTree: deep }).handler.frames(1);
  assert.equal(deepRows.length, 11, 'main frame + 10 levels (depth > MAX_FRAME_DEPTH stops)');
});

test('L5S2 find serializes the query, clamps the limit, and passes evaluate through', async () => {
  const evaluateResult = { query: 'hello', matches: [{ index: 0, text: 'hello' }], total_text_chars: 11 };
  const f = directFixture({ evaluateResult });
  const result = await f.handler.find(1, { query: 'hello' });
  assert.deepEqual(result, evaluateResult, 'the evaluate result passes through untouched');
  assert.equal(f.calls.evaluate.length, 1);
  assert.ok(f.calls.evaluate[0].expression.includes('"hello"'), 'the query is JSON-serialized into the expression');
  assert.ok(f.calls.evaluate[0].expression.includes('results.length < 20'), 'default limit 20');

  const high = directFixture({ evaluateResult });
  await high.handler.find(1, { query: 'q', limit: 500 });
  assert.ok(high.calls.evaluate[0].expression.includes('results.length < 100'), 'limit clamps at 100');
  const low = directFixture({ evaluateResult });
  await low.handler.find(1, { query: 'q', limit: -3 });
  assert.ok(low.calls.evaluate[0].expression.includes('results.length < 1'), 'limit clamps at 1');
  const frameScoped = directFixture({ evaluateResult });
  await frameScoped.handler.find(1, { query: 'q', frame_id: 'F2' });
  assert.equal(frameScoped.calls.evaluate[0].frameId, 'F2', 'frame_id routes to evaluate');
});

test('L5S2 accessibilitySnapshot maps AX nodes verbatim with bounds', async () => {
  const axNodes = [
    {
      nodeId: 'n1',
      parentId: 'root',
      role: { value: 'r'.repeat(150) },
      name: { value: 'n'.repeat(600) },
      ignored: false,
      childIds: Array.from({ length: 150 }, (_, i) => `c${i}`),
    },
    { nodeId: 2, role: { value: 'button' }, name: { value: 'Go' }, ignored: true, childIds: [] },
  ];
  const f = directFixture({ axNodes });
  const rows = await f.handler.accessibilitySnapshot(1, {});
  assert.deepEqual(f.calls.sendCommand[0], { tabId: 1, method: 'Accessibility.getFullAXTree', params: undefined });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].node_id, 'n1');
  assert.equal(rows[0].parent_id, 'root');
  assert.equal(rows[0].role.length, 100, 'role slices at 100');
  assert.equal(rows[0].name.length, 500, 'name slices at 500');
  assert.equal(rows[0].ignored, false);
  assert.equal(rows[0].child_ids.length, 100, 'child_ids slice at 100');
  assert.deepEqual(rows[1], { node_id: '2', parent_id: null, role: 'button', name: 'Go', ignored: true, child_ids: [] });

  const capped = directFixture({ axNodes: Array.from({ length: 10 }, (_, i) => ({ nodeId: `n${i}`, role: {}, name: {}, childIds: [] })) });
  const cappedRows = await capped.handler.accessibilitySnapshot(1, { max_nodes: 3 });
  assert.equal(cappedRows.length, 3, 'max_nodes caps the node list');
  const defaultCap = directFixture({ axNodes: Array.from({ length: 10 }, (_, i) => ({ nodeId: `n${i}`, role: {}, name: {}, childIds: [] })) });
  const defaultRows = await defaultCap.handler.accessibilitySnapshot(1, { max_nodes: 99999 });
  assert.equal(defaultRows.length, 10, 'min(2000, max_nodes) keeps small lists whole');
});

test('L5S2 fix (turn 45): boundary caps hold on oversized inputs (AX 500/2000, frames 200 rows)', async () => {
  const many = Array.from({ length: 2500 }, (_, i) => ({
    nodeId: `n${i}`,
    role: { value: 'generic' },
    name: { value: `node ${i}` },
    childIds: [],
  }));
  const def = directFixture({ axNodes: many });
  const defRows = await def.handler.accessibilitySnapshot(1, {});
  assert.equal(defRows.length, 500, 'the default max_nodes 500 caps an oversized AX tree');

  const big = directFixture({ axNodes: many });
  const bigRows = await big.handler.accessibilitySnapshot(1, { max_nodes: 99999 });
  assert.equal(bigRows.length, 2000, 'min(2000, max_nodes) caps at 2000 on oversized input');

  const wide = {
    frame: { id: 'MAIN', url: 'https://app.example.test/', securityOrigin: 'https://app.example.test' },
    childFrames: Array.from({ length: 250 }, (_, i) => ({
      frame: { id: `F${i}`, url: 'https://app.example.test/' },
      childFrames: [],
    })),
  };
  const wideRows = await directFixture({ frameTree: wide }).handler.frames(1);
  assert.equal(wideRows.length, 200, 'flattenFrames caps the row list at 200 on a wide tree');
});
