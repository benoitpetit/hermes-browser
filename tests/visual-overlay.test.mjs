import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import {
  OVERLAY_COLOR,
  visualCleanupExpression,
  visualEndExpression,
  visualSetupExpression,
  visualShowExpression,
} from '../extension/visual-overlay.mjs';

function createOverlayContext() {
  const state = { host: null, timers: new Map(), nextTimerId: 1, animationEnd: null };
  const makeClassList = () => {
    const values = new Set();
    return {
      add: (...names) => names.forEach((name) => values.add(name)),
      remove: (...names) => names.forEach((name) => values.delete(name)),
      contains: (name) => values.has(name),
    };
  };
  const makeNode = (tagName = 'div') => {
    const attributes = new Map();
    const values = new Map();
    const node = {
      tagName,
      isConnected: true,
      style: {
        cssText: '',
        display: '',
        visibility: '',
        values,
        priorities: new Map(),
        setProperty(name, value, priority = '') {
          values.set(name, value);
          this.priorities.set(name, priority);
          if (name === 'display') this.display = value;
        },
        getPropertyValue(name) { return values.get(name) ?? (name === 'display' ? this.display : ''); },
        getPropertyPriority(name) { return this.priorities.get(name) ?? ''; },
        removeProperty(name) {
          const previous = this.getPropertyValue(name);
          values.delete(name);
          this.priorities.delete(name);
          if (name === 'display') this.display = '';
          return previous;
        },
      },
      classList: makeClassList(),
      children: [],
      appendChild(child) { this.children.push(child); return child; },
      getBoundingClientRect() { return { x: 0, y: 0, width: 0, height: 0 }; },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      removeAttribute(name) { attributes.delete(name); },
      remove() {
        this.isConnected = false;
        if (state.host === this) state.host = null;
      },
    };
    if (tagName === 'div') {
      const layer = makeNode('layer');
      const cursor = makeNode('cursor');
      const bubble = makeNode('bubble');
      const track = makeNode('track');
      const caret = makeNode('caret');
      const shutter = makeNode('shutter');
      const knob = makeNode('knob');
      const shadow = {
        innerHTML: '',
        querySelector(selector) {
          if (selector === '.hv-particles') return layer;
          if (selector === '.hv-cursor') return cursor;
          if (selector === '.hv-bubble') return bubble;
          if (selector === '.hv-track') return track;
          if (selector === '.hv-caret') return caret;
          if (selector === '.hv-shutter') return shutter;
          if (selector === '.hv-knob') return knob;
          return null;
        },
      };
      node.attachShadow = () => { node.shadowRoot = shadow; return shadow; };
    } else if (tagName === 'cursor') {
      node.querySelector = (selector) => selector === 'svg' ? {
        addEventListener(type, callback) {
          if (type === 'animationend') state.animationEnd = callback;
        },
      } : null;
    }
    return node;
  };
  let rafTime = 0;
  const context = {
    document: {
      getElementById(id) { return state.host?.id === id ? state.host : null; },
      createElement(tagName) { return makeNode(tagName); },
      documentElement: { appendChild(node) { state.host = node; return node; } },
    },
    window: {
      innerWidth: 1024,
      innerHeight: 768,
      performance: { now: () => rafTime },
      requestAnimationFrame(callback) { rafTime += 16; callback(rafTime); return rafTime; },
      cancelAnimationFrame() {},
      setTimeout(callback, delay) {
        const id = state.nextTimerId++;
        state.timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout(id) { state.timers.delete(id); },
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  return { context, state };
}

test('overlay source defines particles, cursor and action feedback without selection frames', () => {
  assert.equal(OVERLAY_COLOR.toLowerCase(), '#e9c503');
  const source = visualSetupExpression();
  assert.match(source, /const OVERLAY_VERSION = '17';/);
  assert.doesNotMatch(source, /hv-check/, 'the generic action bracket must not imply a successful checked state');
  for (const selector of ['hv-particles', 'hv-cursor', 'hv-ring', 'hv-bubble', 'hv-track', 'hv-caret', 'hv-shutter']) {
    assert.ok(source.includes(selector), `missing ${selector}`);
  }
  for (const frame of ['hv-frame', 'hv-target', 'hv-bracket']) {
    assert.doesNotMatch(source, new RegExp(`\\.${frame}`), `selection frame ${frame} should be removed`);
  }
  assert.doesNotMatch(source, /inset: 3px/);
  assert.doesNotMatch(source, /(?<!data-)hv-(?:typing|scroll|state|capture|selection|line)/);
  assert.equal((source.match(/\binfinite\b/g) ?? []).length, 2, 'ambient particles and typing caret may loop');
  assert.match(source, /hv-particle-drift/);
  assert.match(source, /:host\(\.hv-active\) \.hv-particles \.hv-particle/);
  assert.match(source, /prefers-reduced-motion: reduce/);
  assert.match(source, /data-hv-capture-hidden/);
  assert.match(source, /hv-cursor-arrive/);
  assert.match(source, /hv-idle/);
  assert.match(source, /transition: opacity 220ms/);
});

test('setup and show are idempotent and cleanup removes the controlled overlay', () => {
  const { context, state } = createOverlayContext();
  const setup = visualSetupExpression();
  assert.equal(vm.runInContext(setup, context), true);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);
  const originalHost = state.host;
  assert.ok(originalHost, 'first show should create the overlay host');
  assert.equal(vm.runInContext(setup, context), true, 'repeated setup should reuse the versioned host');
  assert.equal(state.host, originalHost);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);
  assert.equal(state.host.classList.contains('hv-active'), true);
  assert.equal(state.host.shadowRoot.querySelector('.hv-particles').children.length, 72);
  assert.equal(context.window.__hermesVisualOverlay.isVisible(), true);
  assert.equal(vm.runInContext(visualCleanupExpression(), context), true);
  assert.equal(state.host, null);
  assert.equal(context.window.__hermesVisualOverlay.isVisible(), false);
  assert.equal(vm.runInContext(visualCleanupExpression(), context), false);
});

test('setup replaces an overlay host from the previous version', () => {
  const { context, state } = createOverlayContext();
  assert.equal(vm.runInContext(visualSetupExpression(), context), true);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);
  const staleHost = state.host;
  staleHost.setAttribute('data-hv-version', '15');

  assert.equal(vm.runInContext(visualSetupExpression(), context), true);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);
  assert.notEqual(state.host, staleHost);
  assert.equal(staleHost.isConnected, false);
  assert.equal(state.host.getAttribute('data-hv-version'), '17');
});

test('mouse actions smoothly track the cursor and keep typing feedback until action cleanup', () => {
  const { context, state } = createOverlayContext();
  vm.runInContext(visualSetupExpression(), context);
  const firstRect = { x: 10, y: 20, width: 80, height: 30 };
  assert.equal(vm.runInContext(visualShowExpression({ action: 'click', rect: firstRect }), context), true);

  const shadow = state.host.shadowRoot;
  const cursor = shadow.querySelector('.hv-cursor');
  assert.equal(cursor.style.getPropertyValue('--hv-cx'), '50px');
  assert.equal(cursor.style.getPropertyValue('--hv-cy'), '35px');
  assert.equal(cursor.classList.contains('hv-active'), true);

  assert.equal(vm.runInContext(visualEndExpression({ action: 'click' }), context), true);
  assert.equal(cursor.classList.contains('hv-click'), true);
  assert.equal([...state.timers.values()][0].delay, 1800);

  const inputRect = { x: 100, y: 60, width: 140, height: 32 };
  assert.equal(vm.runInContext(visualShowExpression({ action: 'type', rect: inputRect }), context), true);
  assert.equal(state.timers.size, 0, 'a new action must cancel the previous hide timer');
  assert.equal(shadow.querySelector('.hv-caret').classList.contains('hv-active'), true);
  assert.equal(cursor.classList.contains('hv-click'), false);
  assert.equal(cursor.style.getPropertyValue('--hv-cx'), '222px');
  assert.equal(cursor.style.getPropertyValue('--hv-cy'), '76px');
  assert.equal(vm.runInContext(visualEndExpression({ action: 'type' }), context), true);
  assert.equal([...state.timers.values()][0].delay, 2600);

  assert.equal(vm.runInContext(visualCleanupExpression(), context), true);
  assert.equal(state.timers.size, 0);
});

test('mouse cursor stays visible while idle and after transient action cleanup', () => {
  const { context, state } = createOverlayContext();
  vm.runInContext(visualSetupExpression(), context);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);

  const cursor = state.host.shadowRoot.querySelector('.hv-cursor');
  assert.equal(cursor.classList.contains('hv-active'), true);
  assert.equal(cursor.classList.contains('hv-idle'), true);
  assert.equal(cursor.classList.contains('hv-entering'), true);
  assert.equal(cursor.style.getPropertyValue('--hv-cx'), '980px');
  assert.equal(cursor.style.getPropertyValue('--hv-cy'), '522px');
  assert.equal(typeof state.animationEnd, 'function');
  state.animationEnd();
  assert.equal(cursor.classList.contains('hv-entering'), false, 'the entrance class should clear when the one-shot animation ends');

  assert.equal(vm.runInContext(visualShowExpression({ action: 'click', rect: { x: 10, y: 20, width: 80, height: 30 } }), context), true);
  assert.equal(cursor.classList.contains('hv-idle'), false);
  assert.equal(vm.runInContext(visualEndExpression({ action: 'click' }), context), true);
  const timers = [...state.timers.entries()];
  for (const [timerId, timer] of timers) {
    timer.callback();
    state.timers.delete(timerId);
  }
  assert.equal(cursor.classList.contains('hv-active'), true);
  assert.equal(cursor.classList.contains('hv-click'), false);
  assert.equal(cursor.classList.contains('hv-idle'), true);
  assert.equal(cursor.style.getPropertyValue('--hv-cx'), '16px');
});

test('manual extension disconnect removes the overlay before releasing the debugger', async () => {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const detachBody = source.match(/async function detachTab\(tabId\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
  const clearIndex = detachBody.indexOf('await clearControlOverlay(tabId)');
  const debuggerDetachIndex = detachBody.indexOf('await chrome.debugger.detach({ tabId })');

  assert.ok(clearIndex >= 0, 'manual detachment must clean up the visual overlay');
  assert.ok(debuggerDetachIndex > clearIndex, 'overlay cleanup must complete before CDP is detached');
  assert.match(source, /if \(attachedTabs\.has\(tab\.id\)\) await detachTab\(tab\.id\)/,
    'the extension action must route its manual disconnect through detachTab');
});

test('show drives labels, caret and scroll track per action', () => {
  const { context } = createOverlayContext();
  vm.runInContext(visualSetupExpression(), context);
  const shadow = () => context.document.getElementById('hermes-visual-overlay').shadowRoot;
  const q = (selector) => shadow().querySelector(selector);
  const show = (params) => vm.runInContext(visualShowExpression(params), context);
  const end = (params) => vm.runInContext(visualEndExpression(params), context);

  show({ action: 'click', rect: { x: 10, y: 20, width: 40, height: 20 } });
  assert.equal(q('.hv-bubble').textContent, 'Click');
  show({ action: 'click', count: 2, rect: { x: 10, y: 20, width: 40, height: 20 } });
  assert.equal(q('.hv-bubble').textContent, 'Double click');
  show({ action: 'hover', rect: { x: 10, y: 20, width: 40, height: 20 } });
  assert.equal(q('.hv-bubble').textContent, 'Hover');

  show({ action: 'scroll', direction: 'down', amount: 800 });
  assert.equal(q('.hv-cursor').classList.contains('hv-label'), true);
  assert.equal(q('.hv-bubble').textContent, 'Scroll ↓ 800');
  assert.equal(q('.hv-track').classList.contains('hv-active'), true);
  assert.equal(q('.hv-knob').style.top, '0px');
  show({ action: 'scroll', direction: 'up', amount: 800 });
  assert.equal(q('.hv-knob').style.top, '86px');

  show({ action: 'check', desired: false, rect: { x: 40, y: 50, width: 20, height: 20 } });
  assert.equal(q('.hv-bubble').textContent, 'Uncheck');
  assert.equal(q('.hv-caret').classList.contains('hv-active'), false);

  show({ action: 'press', key: 's', rect: { x: 40, y: 50, width: 20, height: 20 } });
  assert.equal(q('.hv-bubble').textContent, 'Hidden keyboard key');
  show({ action: 'press', key: 'Control+V', rect: { x: 40, y: 50, width: 20, height: 20 } });
  assert.equal(q('.hv-bubble').textContent, 'Hidden keyboard key');
  show({ action: 'press', key: 'Enter', rect: { x: 40, y: 50, width: 20, height: 20 } });
  assert.equal(q('.hv-bubble').textContent, 'Key: Enter');

  show({ action: 'type', textLength: 0, rect: { x: 20, y: 30, width: 200, height: 32 } });
  assert.equal(q('.hv-bubble').textContent, 'Clear');
  show({ action: 'type', textLength: 5, rect: { x: 20, y: 30, width: 200, height: 32 } });
  assert.equal(q('.hv-caret').classList.contains('hv-active'), true);
  assert.equal(q('.hv-bubble').textContent, 'Typing (5 chars)');
  assert.equal(q('.hv-caret').style.height, '16px');

  show({
    action: 'drag',
    from: { x: 0, y: 0, width: 20, height: 20 },
    to: { x: 300, y: 200, width: 40, height: 40 },
    rect: { x: 0, y: 0, width: 20, height: 20 },
  });
  assert.equal(q('.hv-bubble').textContent, 'Drag');

  show({ action: 'scroll_to', rect: { x: 100, y: 400, width: 50, height: 60 } });
  assert.equal(q('.hv-bubble').textContent, 'Scroll to element');

  assert.equal(end({ action: 'scroll' }), true);
});

test('overlay stays hidden only during screenshot capture and restores after nested captures', () => {
  const { context, state } = createOverlayContext();
  vm.runInContext(visualSetupExpression(), context);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);

  const overlay = context.window.__hermesVisualOverlay;
  assert.equal(typeof overlay.hideForCapture, 'function');
  assert.equal(typeof overlay.restoreAfterCapture, 'function');
  state.host.style.setProperty('display', 'contents', 'important');
  assert.equal(overlay.hideForCapture(), true);
  assert.equal(state.host.style.getPropertyValue('display'), 'none');
  assert.equal(state.host.style.getPropertyPriority('display'), 'important');
  assert.equal(state.host.getAttribute('data-hv-capture-hidden'), 'true');
  assert.equal(overlay.hideForCapture(), true);
  assert.equal(overlay.restoreAfterCapture(), true);
  assert.equal(state.host.style.getPropertyValue('display'), 'none');
  assert.equal(overlay.restoreAfterCapture(), true);
  assert.equal(state.host.style.getPropertyValue('display'), 'contents');
  assert.equal(state.host.style.getPropertyPriority('display'), 'important');
  assert.equal(state.host.getAttribute('data-hv-capture-hidden'), null);
  assert.equal(overlay.restoreAfterCapture(), false);
  assert.equal(state.host.shadowRoot.querySelector('.hv-frame'), null);
  assert.equal(state.host.shadowRoot.querySelector('.hv-target'), null);
  assert.equal(state.host.shadowRoot.querySelector('.hv-bracket'), null);
  assert.equal(state.host.classList.contains('hv-active'), true);
  assert.equal(state.host.shadowRoot.querySelector('.hv-cursor').classList.contains('hv-active'), true);
});
