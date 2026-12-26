import assert from 'node:assert/strict';
import test from 'node:test';
import { createPdfHandler } from '../extension/pdf.mjs';
import { EXTENSION_ALLOWLIST } from '../scripts/release-allowlists.mjs';
import { loadBackground } from './extension-background-harness.mjs';

test('MAIN-01 PDF MV3 factory requires the sendCommand surface', () => {
  assert.throws(() => createPdfHandler({}), TypeError);
  assert.throws(() => createPdfHandler({ sendCommand: 'nope' }), /sendCommand is required/);
});

test('MAIN-01 PDF MV3 render preserves CDP params normalization and result shape', async () => {
  const calls = [];
  const handler = createPdfHandler({
    sendCommand: async (tabId, method, params) => {
      calls.push({ tabId, method, params });
      return { data: 'JVBERi0xLjQ=' };
    },
  });

  const rendered = await handler.render(3, {
    print_background: false,
    scale: 2,
    page_range: '1-2',
    margin_top: 0.5,
    margin_bottom: 0,
    paper_width: 8.5,
  });
  assert.deepEqual(calls[0], {
    tabId: 3,
    method: 'Page.printToPDF',
    params: {
      print_background: false,
      scale: 2,
      page_range: '1-2',
      margin_top: 0.5,
      margin_bottom: 0,
      paper_width: 8.5,
    },
  }, 'provided fields are normalized and forwarded, margin_bottom 0 is kept ( != null )');
  assert.deepEqual(rendered, { base64: 'JVBERi0xLjQ=', tab_id: 3 });

  await handler.render(4, {});
  assert.deepEqual(calls[1], {
    tabId: 4,
    method: 'Page.printToPDF',
    params: { print_background: true, scale: 1 },
  }, 'omitted fields stay omitted and defaults are print_background true / scale 1');

  await handler.render(5, { print_background: 0, scale: '1.5', margin_left: null, paper_height: undefined });
  assert.deepEqual(calls[2].params, { print_background: false, scale: 1.5 }, 'Boolean/Number coercion matches the original and null/undefined optionals stay omitted');
});

test('MAIN-01 real extension dispatch preserves browser.pdf, its SEC-13 gate, and release input', async () => {
  assert.equal(EXTENSION_ALLOWLIST.includes('pdf.mjs'), true);
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic' }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });

  await assert.rejects(
    env.request('browser.pdf', { tab_id: 1 }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );

  const rendered = await env.request('browser.pdf', {
    tab_id: 1,
    confirm: true,
    print_background: false,
    scale: 2,
    page_range: '1-2',
    margin_top: 0.5,
    paper_width: 8.5,
  });
  assert.deepEqual(rendered, { base64: Buffer.from('%PDF-1.4 fake').toString('base64'), tab_id: 1 });
  const commands = env.state.commands.filter((command) => command.method === 'Page.printToPDF');
  assert.deepEqual(commands.map((command) => command.params), [
    { print_background: false, scale: 2, page_range: '1-2', margin_top: 0.5, paper_width: 8.5 },
  ]);
});

test('MAIN-01 PDF production adapter preserves the CDP sendCommand receiver path', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://app.example.test/', title: 'Synthetic' }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const calls = [];
  const original = env.chrome.debugger.sendCommand;
  env.chrome.debugger.sendCommand = function (...args) {
    calls.push({ receiver: this, args });
    return original.apply(this, args);
  };

  await env.request('browser.pdf', { tab_id: 1, confirm: true });

  const printCalls = calls.filter((call) => call.args[1] === 'Page.printToPDF');
  assert.equal(printCalls.length, 1, 'the render reached chrome.debugger.sendCommand');
  assert.equal(printCalls[0].receiver, env.chrome.debugger, 'sendCommand keeps the chrome.debugger receiver');
  assert.deepEqual(printCalls[0].args[0], { tabId: 1 });
});
