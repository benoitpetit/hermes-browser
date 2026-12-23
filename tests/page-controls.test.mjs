import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { collectPage } from '../extension/page-controls.mjs';

function makeButton(label, style, rect = { x: 0, y: 0, width: 20, height: 12 }) {
  const scrollCalls = [];
  return {
    tagName: 'BUTTON',
    style,
    labels: [],
    innerText: label,
    textContent: label,
    scrollCalls,
    getAttribute(name) {
      if (name === 'aria-label') return label;
      if (name === 'role') return 'button';
      return null;
    },
    getBoundingClientRect: () => rect,
    scrollIntoView: (options) => scrollCalls.push(options),
  };
}

test('scroll target indices skip hidden controls exactly like page snapshots', () => {
  const hidden = [
    makeButton('display hidden', { display: 'none', visibility: 'visible', opacity: '1' }),
    makeButton('visibility hidden', { display: 'block', visibility: 'hidden', opacity: '1' }),
    makeButton('transparent', { display: 'block', visibility: 'visible', opacity: '0' }),
    makeButton('zero size', { display: 'block', visibility: 'visible', opacity: '1' }, { x: 0, y: 0, width: 0, height: 12 }),
  ];
  const target = makeButton('first visible target', { display: 'block', visibility: 'visible', opacity: '1' });
  const originals = new Map(['document', 'getComputedStyle', 'location'].map((key) => [key, globalThis[key]]));
  globalThis.document = {
    title: 'Test page',
    body: { innerText: '' },
    querySelectorAll: () => [...hidden, target],
    getElementById: () => null,
  };
  globalThis.getComputedStyle = (element) => element.style;
  globalThis.location = { href: 'https://example.test/' };

  try {
    const result = collectPage(false, 500, 0, 0, true);
    assert.equal(result?.label, 'first visible target');
    assert.deepEqual(target.scrollCalls, [{ behavior: 'instant', block: 'center', inline: 'center' }]);
    assert.ok(hidden.every((element) => element.scrollCalls.length === 0));
  } finally {
    for (const [key, value] of originals) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('scroll target uses an instant scroll and reports its post-scroll viewport rect', () => {
  const originals = new Map(['document', 'getComputedStyle', 'location', 'window'].map((key) => [key, globalThis[key]]));
  let rect = { x: 12, y: 1200, width: 100, height: 40 };
  const target = makeButton('offscreen target', { display: 'block', visibility: 'visible', opacity: '1' }, rect);
  target.getBoundingClientRect = () => rect;
  target.scrollIntoView = (options) => {
    target.scrollCalls.push(options);
    rect = { ...rect, y: 360 };
  };
  globalThis.document = {
    title: 'Test page',
    body: { innerText: '' },
    querySelectorAll: () => [target],
    getElementById: () => null,
  };
  globalThis.getComputedStyle = (element) => element.style;
  globalThis.location = { href: 'https://example.test/' };
  globalThis.window = { innerWidth: 1024, innerHeight: 768 };

  try {
    const result = collectPage(false, 500, 0, 0, true);
    assert.deepEqual(target.scrollCalls, [{ behavior: 'instant', block: 'center', inline: 'center' }]);
    assert.equal(result.inViewport, true);
    assert.deepEqual(result.rect, { x: 12, y: 360, width: 100, height: 40 });
  } finally {
    for (const [key, value] of originals) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('ordinary shipping labels are not treated as sensitive controls', () => {
  const shipping = makeButton('shipping address', { display: 'block', visibility: 'visible', opacity: '1' });
  const originals = new Map(['document', 'getComputedStyle', 'location'].map((key) => [key, globalThis[key]]));
  globalThis.document = {
    title: 'Test page',
    body: { innerText: '' },
    querySelectorAll: () => [shipping],
    getElementById: () => null,
  };
  globalThis.getComputedStyle = (element) => element.style;
  globalThis.location = { href: 'https://example.test/' };

  try {
    const result = collectPage(false, 500);
    assert.equal(result.refs[0].sensitive, false);
  } finally {
    for (const [key, value] of originals) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('standalone and batch scroll actions share the visible page control collector', async () => {
  const background = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  assert.match(background, /import \{ collectPage \} from '\.\/page-controls\.mjs';/);
  assert.match(background, /async function scrollControlIntoView\(tabId, target\)[\s\S]*collectPage\.toString\(\)[\s\S]*target\.frameId/);
  assert.equal((background.match(/scrollControlIntoView\(tabId, target\)/g) ?? []).length, 5);
  assert.match(background, /async function fillControl\([\s\S]*?scrollControlIntoView\(tabId, target\)/);
});
