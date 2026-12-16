import test from 'node:test';
import assert from 'node:assert/strict';

import {
  framePathToMain,
  mapRectThroughFrameOwner,
  resolveFrameControlTarget,
  scopeControlReferences,
  shouldClickForCheckedState,
} from '../extension/frame-targets.mjs';

test('snapshot control references retain their frame and cannot collide across frame snapshots', () => {
  const [mainReference] = scopeControlReferences([{ ref: 'e1', index: 0 }], 'main', 'main');
  const [firstFrameReference] = scopeControlReferences([{ ref: 'e1', index: 0 }], 'frame-a', 'main');
  const [secondFrameReference] = scopeControlReferences([{ ref: 'e1', index: 0 }], 'frame-b', 'main');

  assert.equal(mainReference.ref, 'e1');
  assert.equal(mainReference.frameId, 'main');
  assert.equal(firstFrameReference.frameId, 'frame-a');
  assert.equal(secondFrameReference.frameId, 'frame-b');
  assert.notEqual(firstFrameReference.ref, mainReference.ref);
  assert.notEqual(firstFrameReference.ref, secondFrameReference.ref);
});

test('nested frame ancestry is ordered from target frame to main frame', () => {
  const parents = new Map([['main', null], ['frame-a', 'main'], ['frame-b', 'frame-a']]);
  assert.deepEqual(framePathToMain('frame-b', 'main', parents), [
    { frameId: 'frame-b', parentFrameId: 'frame-a' },
    { frameId: 'frame-a', parentFrameId: 'main' },
  ]);
  assert.throws(() => framePathToMain('orphan', 'main', parents), /does not belong/i);
});

test('iframe-local target rectangles map through owner offsets, borders, and scale', () => {
  assert.deepEqual(mapRectThroughFrameOwner(
    { x: 30, y: 40, width: 20, height: 10 },
    { x: 100, y: 200, width: 220, height: 120, clientLeft: 5, clientTop: 5, offsetWidth: 110, offsetHeight: 60 },
  ), { x: 170, y: 290, width: 40, height: 20 });
});

test('control target evaluation and pointer geometry follow the snapshot frame', async () => {
  const evaluated = [];
  const ownerRequests = [];
  const target = await resolveFrameControlTarget({
    reference: { index: 3, fingerprint: 'same-control', frameId: 'child', mainFrameId: 'main', sensitive: false },
    frameInfo: { mainFrameId: 'main', parentById: new Map([['main', null], ['child', 'main']]) },
    evaluateTarget: async (index, frameId) => {
      evaluated.push({ index, frameId });
      return { index, fingerprint: 'same-control', rect: { x: 10, y: 20, width: 30, height: 12 }, disabled: false };
    },
    getFrameOwner: async (frameId, parentFrameId) => {
      ownerRequests.push({ frameId, parentFrameId });
      return { x: 100, y: 200, width: 220, height: 120, clientLeft: 5, clientTop: 5, offsetWidth: 110, offsetHeight: 60 };
    },
  });

  assert.deepEqual(evaluated, [{ index: 3, frameId: 'child' }]);
  assert.deepEqual(ownerRequests, [{ frameId: 'child', parentFrameId: 'main' }]);
  assert.deepEqual(target.rect, { x: 130, y: 250, width: 60, height: 24 });
  assert.equal(target.frameId, 'child');
});

test('checked-state planning rejects impossible radio unchecks and clicks only when needed', () => {
  assert.throws(
    () => shouldClickForCheckedState({ current: true, desired: false, isRadio: true }),
    /selected radio.*cannot be unchecked/i,
  );
  assert.equal(shouldClickForCheckedState({ current: false, desired: false, isRadio: true }), false);
  assert.equal(shouldClickForCheckedState({ current: false, desired: true, isRadio: true }), true);
  assert.equal(shouldClickForCheckedState({ current: true, desired: false, isRadio: false }), true);
});
