import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { mouseButtonBits } from '../extension/helpers.mjs';

test('mouseButtonBits maps CDP buttons bitmask', () => {
  assert.equal(mouseButtonBits('left'), 1);
  assert.equal(mouseButtonBits('right'), 2);
  assert.equal(mouseButtonBits('middle'), 4);
  assert.equal(mouseButtonBits('unknown'), 1);
});

test('CDP mouse click and drag events carry button state', async () => {
  const background = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const clickAt = background.slice(background.indexOf('async function clickAt'), background.indexOf('async function pressKey'));
  assert.match(clickAt, /type: 'mousePressed'[^}]*button, buttons,/);
  assert.match(clickAt, /type: 'mouseReleased'[^}]*buttons: 0/);
  const drag = background.slice(background.indexOf("case 'browser.drag'"), background.indexOf("case 'browser.fill'"));
  assert.match(drag, /await steppedDrag\(tabId, x1, y1, x2, y2\)/);
  const stepped = background.slice(background.indexOf('async function steppedDrag'), background.indexOf('async function pressKey'));
  assert.match(stepped, /type: 'mousePressed'[^}]*buttons: mouseButtonBits\('left'\)/);
  assert.match(stepped, /type: 'mouseReleased'[^}]*buttons: 0/);
  assert.match(stepped, /try \{[\s\S]*?for \(let index = 1; index <= steps; index \+= 1\)[\s\S]*?\} finally \{[\s\S]*?type: 'mouseReleased'/);
  assert.match(stepped, /let lastX = x1, lastY = y1/);
  assert.match(stepped, /await move\(x, y\);\s*lastX = x;\s*lastY = y;/);
  assert.match(stepped, /type: 'mouseReleased', x: lastX, y: lastY/);
  assert.match(
    background,
    /else if \(step\.action === 'drag'\)[\s\S]*?await steppedDrag\(tabId, x1, y1, x2, y2\)/,
  );
});
