import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  OVERLAY_COLOR,
  visualCleanupExpression,
  visualEndExpression,
  visualSetupExpression,
  visualShowExpression,
} from '../extension/visual-overlay.mjs';

function createOverlayContext() {
  const state = { host: null, timers: new Map(), nextTimerId: 1 };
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
        visibility: '',
        values,
        setProperty(name, value) { values.set(name, value); },
        getPropertyValue(name) { return values.get(name) ?? ''; },
      },
      classList: makeClassList(),
      children: [],
      appendChild(child) { this.children.push(child); return child; },
      getBoundingClientRect() { return { x: 0, y: 0, width: 0, height: 0 }; },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      remove() {
        this.isConnected = false;
        if (state.host === this) state.host = null;
      },
    };
    if (tagName === 'div') {
      const frame = makeNode('frame');
      const layer = makeNode('layer');
      const target = makeNode('target');
      const cursor = makeNode('cursor');
      const shadow = {
        innerHTML: '',
        querySelector(selector) {
          if (selector === '.hv-frame') return frame;
          if (selector === '.hv-particles') return layer;
          if (selector === '.hv-target') return target;
          if (selector === '.hv-cursor') return cursor;
          return null;
        },
      };
      node.attachShadow = () => { node.shadowRoot = shadow; return shadow; };
    }
    return node;
  };
  const context = {
    document: {
      getElementById(id) { return state.host?.id === id ? state.host : null; },
      createElement(tagName) { return makeNode(tagName); },
      documentElement: { appendChild(node) { state.host = node; return node; } },
    },
    window: {
      innerWidth: 1024,
      innerHeight: 768,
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

test('overlay source contains only the viewport frame, particles, and action cursor/target', () => {
  assert.equal(OVERLAY_COLOR.toLowerCase(), '#e9c503');
  const source = visualSetupExpression();
  assert.match(source, /const OVERLAY_VERSION = '13';/);
  for (const selector of ['hv-frame', 'hv-particles', 'hv-cursor', 'hv-target', 'hv-ring']) {
    assert.ok(source.includes(selector), `missing ${selector}`);
  }
  assert.match(source, /inset: 3px/);
  assert.doesNotMatch(source, /hv-(?:typing|scroll|state|capture|selection|line)/);
  assert.doesNotMatch(source, /\binfinite\b/, 'ambient effects must not loop');
  assert.match(source, /opacity: var\(--hv-rest-opacity/,
    'particles should remain visible after their one-shot entrance');
  assert.match(source, /1 both/);
});

test('setup and show are idempotent and cleanup removes the controlled overlay', () => {
  const { context, state } = createOverlayContext();
  const setup = visualSetupExpression();
  assert.equal(vm.runInContext(setup, context), true);
  const originalHost = state.host;
  assert.equal(vm.runInContext(setup, context), true);
  assert.equal(state.host, originalHost, 'repeated setup should reuse the versioned host');
  assert.equal(vm.runInContext(visualShowExpression(), context), true);
  const frame = state.host.shadowRoot.querySelector('.hv-frame');
  assert.equal(frame.classList.contains('hv-active'), true);
  assert.equal(state.host.shadowRoot.querySelector('.hv-particles').children.length, 72);
  assert.equal(context.window.__hermesVisualOverlay.isVisible(), true);
  assert.equal(vm.runInContext(visualCleanupExpression(), context), true);
  assert.equal(state.host, null);
  assert.equal(context.window.__hermesVisualOverlay.isVisible(), false);
  assert.equal(vm.runInContext(visualCleanupExpression(), context), false);
});

test('mouse actions smoothly track the target and keep focus visible until action cleanup', () => {
  const { context, state } = createOverlayContext();
  vm.runInContext(visualSetupExpression(), context);
  const firstRect = { x: 10, y: 20, width: 80, height: 30 };
  assert.equal(vm.runInContext(visualShowExpression({ action: 'click', rect: firstRect }), context), true);

  const shadow = state.host.shadowRoot;
  const target = shadow.querySelector('.hv-target');
  const cursor = shadow.querySelector('.hv-cursor');
  assert.equal(target.style.left, '10px');
  assert.equal(target.style.top, '20px');
  assert.equal(target.style.width, '80px');
  assert.equal(target.style.height, '30px');
  assert.equal(cursor.style.getPropertyValue('--hv-cx'), '50px');
  assert.equal(cursor.style.getPropertyValue('--hv-cy'), '35px');
  assert.equal(cursor.classList.contains('hv-active'), true);

  assert.equal(vm.runInContext(visualEndExpression({ action: 'click' }), context), true);
  assert.equal(cursor.classList.contains('hv-click'), true);
  assert.equal([...state.timers.values()][0].delay, 270);

  const inputRect = { x: 100, y: 60, width: 140, height: 32 };
  assert.equal(vm.runInContext(visualShowExpression({ action: 'type', rect: inputRect }), context), true);
  assert.equal(state.timers.size, 0, 'a new action must cancel the previous hide timer');
  assert.equal(target.classList.contains('hv-focus'), true);
  assert.equal(cursor.classList.contains('hv-click'), false);
  assert.equal(cursor.style.getPropertyValue('--hv-cx'), '222px');
  assert.equal(cursor.style.getPropertyValue('--hv-cy'), '76px');
  assert.equal(vm.runInContext(visualEndExpression({ action: 'type' }), context), true);
  assert.equal([...state.timers.values()][0].delay, 420);

  assert.equal(vm.runInContext(visualCleanupExpression(), context), true);
  assert.equal(state.timers.size, 0);
});

test('mouse cursor stays visible while idle and after transient action cleanup', () => {
  const { context, state } = createOverlayContext();
  vm.runInContext(visualSetupExpression(), context);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);

  const cursor = state.host.shadowRoot.querySelector('.hv-cursor');
  assert.equal(cursor.classList.contains('hv-active'), true);
  assert.equal(cursor.style.getPropertyValue('--hv-cx'), '512px');
  assert.equal(cursor.style.getPropertyValue('--hv-cy'), '384px');

  assert.equal(vm.runInContext(visualShowExpression({ action: 'click', rect: { x: 10, y: 20, width: 80, height: 30 } }), context), true);
  assert.equal(vm.runInContext(visualEndExpression({ action: 'click' }), context), true);
  const [timerId, timer] = [...state.timers.entries()][0];
  timer.callback();
  state.timers.delete(timerId);
  assert.equal(cursor.classList.contains('hv-active'), true);
  assert.equal(cursor.classList.contains('hv-click'), false);
});

test('overlay stays hidden only during screenshot capture and restores after nested captures', () => {
  const { context, state } = createOverlayContext();
  vm.runInContext(visualSetupExpression(), context);
  assert.equal(vm.runInContext(visualShowExpression(), context), true);

  const overlay = context.window.__hermesVisualOverlay;
  assert.equal(typeof overlay.hideForCapture, 'function');
  assert.equal(typeof overlay.restoreAfterCapture, 'function');
  assert.equal(overlay.hideForCapture(), true);
  assert.equal(state.host.style.visibility, 'hidden');
  assert.equal(overlay.hideForCapture(), true);
  assert.equal(overlay.restoreAfterCapture(), true);
  assert.equal(state.host.style.visibility, 'hidden');
  assert.equal(overlay.restoreAfterCapture(), true);
  assert.equal(state.host.style.visibility, '');
  assert.equal(overlay.restoreAfterCapture(), false);
  assert.equal(state.host.shadowRoot.querySelector('.hv-frame').classList.contains('hv-active'), true);
  assert.equal(state.host.shadowRoot.querySelector('.hv-cursor').classList.contains('hv-active'), true);
});
