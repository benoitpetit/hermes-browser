import test from 'node:test';
import assert from 'node:assert/strict';

import { mouseButtonBits } from '../extension/helpers.mjs';

test('mouseButtonBits maps CDP buttons bitmask', () => {
  assert.equal(mouseButtonBits('left'), 1);
  assert.equal(mouseButtonBits('right'), 2);
  assert.equal(mouseButtonBits('middle'), 4);
  assert.equal(mouseButtonBits('unknown'), 1);
});
