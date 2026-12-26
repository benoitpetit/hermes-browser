import { Buffer } from 'node:buffer';
import { writeSync } from 'node:fs';

/** Read secret-free launcher state, failing closed when state is unavailable. */
export function readLauncherShutdownState(launcher) {
  try {
    if (typeof launcher?.getShutdownState === 'function') {
      const state = launcher.getShutdownState();
      if (typeof state?.running !== 'boolean' || typeof state?.startPending !== 'boolean') {
        throw new Error('invalid launcher shutdown state');
      }
      return { running: state.running, startPending: state.startPending };
    }
    const status = launcher?.status?.() ?? { running: false };
    if (typeof status?.running !== 'boolean') throw new Error('invalid launcher status');
    return { running: status.running, startPending: false };
  } catch {
    return { running: true, startPending: true };
  }
}

/**
 * Evaluate launcher stop honesty for server and standalone shutdown.
 * clean === true ONLY when nothing was left running: the launcher must not
 * report running, a previously-running browser must report stopped:true, and
 * no registered child PID may still be alive. A stopped:false answer when
 * nothing was ever launched is the launcher's honest "nothing to stop" and
 * stays clean; the same answer after a launch is NOT clean.
 */
export function evaluateShutdownStop({ stopResult = null, statusBefore = null, statusAfter = null, livePids = [] } = {}) {
  const reasons = [];
  const live = Array.isArray(livePids) ? livePids : [];
  const activeBefore = statusBefore?.running === true || statusBefore?.startPending === true;
  const activeAfter = statusAfter?.running === true || statusAfter?.startPending === true;
  if (stopResult?.running === true) reasons.push('launcher-reported-running');
  if ((activeBefore || activeAfter) && stopResult?.stopped !== true) reasons.push('launcher-stop-incomplete');
  // The after-state backstop overrides a false stopped:true from a late start.
  if (activeAfter) reasons.push('launcher-state-remains');
  if (live.length > 0) reasons.push('registered-child-still-alive');
  return { clean: reasons.length === 0, reasons, stopResult: stopResult ?? null, livePids: live };
}

/** Write an entire warning despite partial synchronous writes; contain fd errors. */
export function writeShutdownWarningSync(text, writeImpl = (data) => writeSync(2, data)) {
  const bytes = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < bytes.length) {
    let written;
    try {
      written = writeImpl(bytes.subarray(offset));
    } catch {
      return false;
    }
    if (!Number.isInteger(written) || written <= 0 || written > bytes.length - offset) return false;
    offset += written;
  }
  return true;
}

/**
 * Report a shutdown evaluation honestly. Clean shutdowns are silent and
 * exit 0; anything else attempts one secret-free synchronous stderr warning
 * (fixed reason identifiers only — no paths, PIDs, tokens, or credentials)
 * and returns 1 even if the writer fails. A stopped:false result must never
 * be logged or reported as clean termination.
 */
export function reportShutdownStop(evaluation, { write = (text) => writeShutdownWarningSync(text) } = {}) {
  if (evaluation?.clean === true) return 0;
  const reasons = Array.isArray(evaluation?.reasons) && evaluation.reasons.length > 0
    ? evaluation.reasons.join(', ')
    : 'unknown';
  try {
    write(`hermes-browser: shutdown incomplete (${reasons}); the browser process may still be running. This is not a clean termination.\n`);
  } catch {
    // The nonzero return is still honest when stderr itself is unavailable.
  }
  return 1;
}
