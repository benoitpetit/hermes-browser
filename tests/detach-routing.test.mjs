import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './extension-background-harness.mjs';

test('browser.detach returns for an unattached tab without attach-on-demand or CDP side effects', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://example.test/', title: 'Synthetic' }] });
  env.chrome.debugger.attach = async () => { throw new Error('attach-on-demand must not be called'); };
  const result = await env.request('browser.detach', { tab_id: 1, confirm: true });
  assert.deepEqual(result, { tab_id: 1, attached: false });
  assert.deepEqual([...env.state.attached], []);
  assert.deepEqual(env.commands, []);
});

test('browser.detach cleans the controlled overlay before releasing the debugger', async () => {
  const env = await loadBackground({ tabs: [{ id: 1, url: 'https://example.test/', title: 'Synthetic' }] });
  await env.request('browser.select', { tab_id: 1, confirm: true });
  const events = [];
  const sendCommand = env.chrome.debugger.sendCommand;
  const detach = env.chrome.debugger.detach;
  env.chrome.debugger.sendCommand = async function (...args) {
    if (args[1] === 'Runtime.evaluate' && String(args[2]?.expression ?? '').includes('__hermesVisualOverlay.cleanup')) {
      events.push('overlay.cleanup');
    }
    return sendCommand.apply(this, args);
  };
  env.chrome.debugger.detach = async function (...args) {
    events.push('debugger.detach');
    return detach.apply(this, args);
  };

  const result = await env.request('browser.detach', { tab_id: 1, confirm: true });
  assert.deepEqual(result, { tab_id: 1, attached: false });
  assert.deepEqual(events, ['overlay.cleanup', 'debugger.detach']);
  assert.deepEqual([...env.state.attached], []);
});
