export function createRecorder({ maxSteps = 50, recordings: recordingsStore = null } = {}) {
  const recordings = new Map();
  const activeByTab = new Map();
  let sequence = 0;
  let replaying = 0;

  const persist = () => {
    if (!recordingsStore) return;
    try {
      recordingsStore.write([...recordings.values()]);
    } catch (error) {
      console.error(`hermes-browser: could not persist recording state: ${error.message}`);
    }
  };

  const normalizeRecording = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || raw.id === '') return null;
    if (!Number.isInteger(raw.tab_id) || raw.tab_id < 1) return null;
    if (!Array.isArray(raw.steps)) return null;
    return {
      id: raw.id,
      tab_id: raw.tab_id,
      name: String(raw.name ?? '').slice(0, 80),
      steps: raw.steps
        .filter((step) => step && typeof step.action === 'string')
        .map((step) => ({ action: String(step.action).slice(0, 80), params: { ...(step.params ?? {}) } })),
      overflow: Boolean(raw.overflow),
      startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : Date.now(),
      stoppedAt: Number.isFinite(raw.stoppedAt) ? raw.stoppedAt : null,
    };
  };

  const restore = () => {
    if (!recordingsStore) return;
    let stored = [];
    let readable = true;
    try {
      stored = recordingsStore.read();
    } catch (error) {
      console.warn(`hermes-browser: recording state unavailable: ${error.message}`);
      readable = false;
      stored = [];
    }
    let restored = 0;
    for (const raw of stored) {
      const recording = normalizeRecording(raw);
      if (!recording) continue;
      if (!recording.stoppedAt) recording.stoppedAt = Date.now();
      recordings.set(recording.id, recording);
      activeByTab.delete(recording.tab_id);
      const match = /^rec_(\d+)$/.exec(recording.id);
      if (match) sequence = Math.max(sequence, Number(match[1]));
      restored += 1;
    }
    if (readable && restored > 0) persist();
  };
  restore();

  const findById = (id) => recordings.get(String(id ?? ''));
  const findFor = ({ recording_id, tab_id } = {}) => {
    if (recording_id) return findById(recording_id);
    if (Number.isInteger(tab_id)) {
      const active = activeByTab.get(tab_id);
      if (active) return recordings.get(active) ?? null;
    }
    return null;
  };
  const summary = (recording, includeSteps = false) => {
    const value = {
      recording_id: recording.id,
      tab_id: recording.tab_id,
      name: recording.name,
      status: recording.stoppedAt ? 'stopped' : 'recording',
      steps_count: recording.steps.length,
      overflow: recording.overflow,
      started_at: recording.startedAt,
      stopped_at: recording.stoppedAt,
    };
    if (includeSteps) value.steps = recording.steps.map((step) => ({ action: step.action, params: { ...step.params } }));
    return value;
  };

  return {
    start({ tab_id: tabId, name } = {}) {
      if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_record start requires a positive tab_id.');
      if (activeByTab.has(tabId)) throw new Error('A recording is already active for this tab. Stop it before starting another.');
      const id = `rec_${++sequence}`;
      const recording = {
        id,
        tab_id: tabId,
        name: String(name ?? '').slice(0, 80),
        steps: [],
        overflow: false,
        startedAt: Date.now(),
        stoppedAt: null,
      };
      recordings.set(id, recording);
      activeByTab.set(tabId, id);
      persist();
      return summary(recording, true);
    },

    stop({ recording_id: recordingId, tab_id: tabId } = {}) {
      let recording = findById(recordingId);
      if (!recording && Number.isInteger(tabId)) {
        const id = activeByTab.get(tabId);
        recording = id ? recordings.get(id) : null;
      }
      if (!recording) throw new Error('No active recording found.');
      recording.stoppedAt ??= Date.now();
      if (activeByTab.get(recording.tab_id) === recording.id) activeByTab.delete(recording.tab_id);
      persist();
      return summary(recording, true);
    },

    status({ recording_id: recordingId, tab_id: tabId } = {}) {
      if (!recordingId && !Number.isInteger(tabId)) {
        return { active: [...activeByTab.values()].map((id) => summary(recordings.get(id))) };
      }
      const recording = findFor({ recording_id: recordingId, tab_id: tabId });
      if (!recording) return { active: false };
      return { active: !recording.stoppedAt, ...summary(recording, true) };
    },

    list() {
      return [...recordings.values()].map((recording) => summary(recording));
    },

    remove({ recording_id: recordingId } = {}) {
      const recording = findById(recordingId);
      if (!recording) throw new Error('Recording not found.');
      recordings.delete(recording.id);
      if (activeByTab.get(recording.tab_id) === recording.id) activeByTab.delete(recording.tab_id);
      persist();
      return { recording_id: recording.id, deleted: true };
    },

    record({ tab_id: tabId, action, params = {} } = {}) {
      if (replaying > 0) return;
      let recording = null;
      if (Number.isInteger(tabId)) {
        const id = activeByTab.get(tabId);
        recording = id ? recordings.get(id) : null;
      } else if (activeByTab.size === 1) {
        recording = recordings.get([...activeByTab.values()][0]) ?? null;
      }
      if (!recording || recording.stoppedAt) return;
      if (recording.steps.length >= maxSteps) {
        if (!recording.overflow) {
          recording.overflow = true;
          persist();
        }
        return;
      }
      recording.steps.push({ action: String(action), params: { ...params } });
      persist();
    },

    get(recordingId) {
      return findById(recordingId) ?? null;
    },

    async replay(recordingId, run) {
      const recording = findById(recordingId);
      if (!recording) throw new Error('Recording not found.');
      if (recording.steps.length === 0) throw new Error('Recording has no steps to replay.');
      if (replaying > 0) throw new Error('A recording replay is already running.');
      replaying += 1;
      try {
        return await run(recording);
      } finally {
        replaying -= 1;
      }
    },

    async suppress(run) {
      replaying += 1;
      try {
        return await run();
      } finally {
        replaying -= 1;
      }
    },
  };
}
