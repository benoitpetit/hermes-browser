let nextFrameReferenceScope = 0;

export function scopeControlReferences(references, frameId, mainFrameId) {
  const isMainFrame = frameId === mainFrameId;
  const namespace = isMainFrame ? '' : `f${(++nextFrameReferenceScope).toString(36)}-`;
  return references.map((reference) => ({
    ...reference,
    ref: `${namespace}${reference.ref}`,
    frameId,
    mainFrameId,
    isMainFrame,
  }));
}

export function framePathToMain(frameId, mainFrameId, parentById) {
  if (!parentById.has(frameId) || !parentById.has(mainFrameId)) {
    throw new Error('The requested frame does not belong to this tab.');
  }
  const path = [];
  const visited = new Set();
  let current = frameId;
  while (current !== mainFrameId) {
    if (visited.has(current)) throw new Error('The requested frame has an invalid parent hierarchy.');
    visited.add(current);
    const parentFrameId = parentById.get(current);
    if (typeof parentFrameId !== 'string' || parentFrameId.length === 0) {
      throw new Error('The requested frame does not belong to this tab.');
    }
    path.push({ frameId: current, parentFrameId });
    current = parentFrameId;
  }
  return path;
}

export function mapRectThroughFrameOwner(rect, owner) {
  if (owner.axisAligned === false) {
    throw new Error('Cannot target controls in a frame with rotated or skewed ancestors.');
  }
  if (
    ![rect.x, rect.y, rect.width, rect.height, owner.x, owner.y, owner.width, owner.height,
      owner.clientLeft, owner.clientTop, owner.offsetWidth, owner.offsetHeight].every(Number.isFinite)
    || rect.width <= 0 || rect.height <= 0 || owner.width <= 0 || owner.height <= 0
    || owner.offsetWidth <= 0 || owner.offsetHeight <= 0
  ) {
    throw new Error('Could not map the control position through its frame owner.');
  }
  const scaleX = owner.width / owner.offsetWidth;
  const scaleY = owner.height / owner.offsetHeight;
  return {
    x: owner.x + (owner.clientLeft + rect.x) * scaleX,
    y: owner.y + (owner.clientTop + rect.y) * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  };
}

export async function resolveFrameControlTarget({ reference, frameInfo, evaluateTarget, getFrameOwner }) {
  if (frameInfo.mainFrameId !== reference.mainFrameId) {
    throw new Error('The page changed after the snapshot. Call browser_snapshot and try again.');
  }
  const metrics = await evaluateTarget(reference.index, reference.frameId);
  if (!metrics || metrics.fingerprint !== reference.fingerprint) {
    throw new Error('The page changed after the snapshot. Call browser_snapshot and try again.');
  }
  if (metrics.disabled) throw new Error('This control is disabled.');
  let rect = metrics.rect;
  for (const frame of framePathToMain(reference.frameId, frameInfo.mainFrameId, frameInfo.parentById)) {
    rect = mapRectThroughFrameOwner(rect, await getFrameOwner(frame.frameId, frame.parentFrameId));
  }
  return {
    ...metrics,
    rect,
    frameId: reference.frameId,
    sensitive: reference.sensitive || metrics.sensitive,
  };
}

export function shouldClickForCheckedState({ current, desired, isRadio = false }) {
  if (isRadio && current && !desired) {
    throw new Error('A selected radio control cannot be unchecked; select another option in its group.');
  }
  return current !== desired;
}
