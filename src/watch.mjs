import { createHash } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { configuredOutputRoots, resolveOutputPath } from './path-policy.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);
const rows = (value) => Array.isArray(value) ? value : Array.isArray(value?.rows) ? value.rows : [];
const networkKey = (row) => String(row?.requestId ?? row?.id ?? row?.url ?? JSON.stringify(row)).slice(0, 240);
const consoleKey = (row) => `${row?.timestamp ?? ''}:${row?.level ?? ''}:${String(row?.text ?? row?.message ?? '')}`;
const eventKind = (method) => {
  if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') return 'console';
  if (String(method).startsWith('Network.')) return 'network';
  if (method === 'Page.frameNavigated') return 'dom';
  return 'cdp';
};

export function createWatcherManager({ broker, now = () => Date.now(), outputRoot = process.cwd(), allowedRoots = configuredOutputRoots(), watchers: watchersStore = null, restore = true } = {}) {
  if (!broker || typeof broker.request !== 'function') throw new TypeError('A broker with request() is required.');
  const watchers = new Map();
  let sequence = 0;

  function summary(watcher) {
    const startedAt = new Date(watcher.startedAt);
    const endedAt = watcher.stoppedAt ? new Date(watcher.stoppedAt) : null;
    return {
      watcher_id: watcher.id,
      status: watcher.running ? 'running' : 'stopped',
      mode: watcher.mode,
      tab_id: watcher.tab_id,
      interval_ms: watcher.intervalMs,
      duration_ms: watcher.durationMs,
      includes: {
        dom: watcher.includeDom,
        network: watcher.includeNetwork,
        console: watcher.includeConsole,
        screenshots: watcher.includeScreenshots,
      },
      output_dir: watcher.outputDir,
      started_at: startedAt.toISOString(),
      stopped_at: endedAt?.toISOString() ?? null,
      elapsed_ms: Math.max(0, (endedAt ?? now()) - watcher.startedAt),
      event_count: watcher.eventSeq,
      reason: watcher.reason,
      last_error: watcher.lastError,
      file_error: watcher.fileError,
      overflow: watcher.overflow,
    };
  }

  const serializableWatcher = (watcher) => ({
    id: watcher.id,
    mode: watcher.mode,
    tab_id: watcher.tab_id,
    intervalMs: watcher.intervalMs,
    durationMs: watcher.durationMs,
    includeDom: watcher.includeDom,
    includeNetwork: watcher.includeNetwork,
    includeConsole: watcher.includeConsole,
    includeScreenshots: watcher.includeScreenshots,
    outputDir: watcher.outputDir,
    maxEvents: watcher.maxEvents,
    startedAt: watcher.startedAt,
    stoppedAt: watcher.stoppedAt,
    reason: watcher.reason,
    lastError: watcher.lastError,
    fileError: watcher.fileError,
    overflow: watcher.overflow,
    eventSeq: watcher.eventSeq,
    events: watcher.events.slice(-200),
    persist: watcher.persist !== false,
  });

  const persistAll = () => {
    if (!watchersStore) return;
    try {
      watchersStore.write([...watchers.values()].map(serializableWatcher));
    } catch (error) {
      console.error(`hermes-browser: could not persist watcher state: ${error.message}`);
    }
  };

  const persist = (watcher) => {
    if (!watchersStore || watcher.persist === false) return;
    persistAll();
  };

  const restoreWatchers = () => {
    if (!watchersStore || !restore) return;
    let stored = [];
    let readable = true;
    try {
      stored = watchersStore.read();
    } catch (error) {
      console.warn(`hermes-browser: watcher state unavailable: ${error.message}`);
      readable = false;
      stored = [];
    }
    let restored = 0;
    for (const raw of stored) {
      if (!raw || typeof raw !== 'object') continue;
      if (typeof raw.id !== 'string' || raw.id === '') continue;
      const tabId = Number.isInteger(raw.tab_id) && raw.tab_id > 0 ? raw.tab_id : null;
      const intervalMs = Number.isInteger(raw.intervalMs) && raw.intervalMs >= 250 ? raw.intervalMs : 1000;
      const durationMs = Number.isInteger(raw.durationMs) && raw.durationMs >= 0 ? raw.durationMs : 0;
      const startedAt = Number.isFinite(raw.startedAt) ? raw.startedAt : now();
      const watcher = {
        id: raw.id,
        mode: raw.mode === 'events' ? 'events' : 'polling',
        tab_id: tabId,
        intervalMs,
        durationMs,
        deadline: durationMs > 0 ? startedAt + durationMs : 0,
        includeDom: raw.includeDom ?? true,
        includeNetwork: raw.includeNetwork ?? true,
        includeConsole: raw.includeConsole ?? true,
        includeScreenshots: raw.includeScreenshots ?? false,
        outputDir: typeof raw.outputDir === 'string' ? raw.outputDir : null,
        maxEvents: Number.isInteger(raw.maxEvents) && raw.maxEvents >= 10 ? raw.maxEvents : 1000,
        events: Array.isArray(raw.events) ? raw.events.slice(-200) : [],
        seenNetwork: new Set(),
        seenConsole: new Set(),
        eventSeq: Number.isInteger(raw.eventSeq) ? raw.eventSeq : 0,
        running: false,
        errors: 0,
        startedAt,
        stoppedAt: Number.isFinite(raw.stoppedAt) ? raw.stoppedAt : now(),
        reason: typeof raw.reason === 'string' ? raw.reason : 'server_restart',
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
        fileError: typeof raw.fileError === 'string' ? raw.fileError : null,
        overflow: Boolean(raw.overflow),
        listener: null,
        timer: null,
        persist: raw.persist !== false,
      };
      if (!watcher.stoppedAt) {
        watcher.stoppedAt = now();
        watcher.reason = 'server_restart';
      }
      watchers.set(watcher.id, watcher);
      const match = /^watch_(\d+)$/.exec(watcher.id);
      if (match) sequence = Math.max(sequence, Number(match[1]));
      restored += 1;
    }
    if (readable && restored > 0) persistAll();
  };
  restoreWatchers();

  async function emit(watcher, event) {
    if (watcher.events.length >= watcher.maxEvents) {
      watcher.running = false;
      watcher.reason = 'max_events';
      return false;
    }
    event.id = ++watcher.eventSeq;
    event.watcher_id = watcher.id;
    event.at = new Date(watcher.lastTick ?? now()).toISOString();
    watcher.events.push(event);
    if (watcher.outputDir) {
      try {
        await mkdir(path.join(watcher.outputDir, 'screenshots'), { recursive: true });
        await appendFile(path.join(watcher.outputDir, 'watch.jsonl'), `${JSON.stringify(event)}\n`);
      } catch (error) {
        watcher.fileError = error.message;
      }
    }
    return true;
  }

  async function poll(watcher) {
    watcher.lastTick = now();
    let errors = 0;

    if (watcher.includeDom) {
      try {
        const snapshot = await broker.request('browser.snapshot', {
          tab_id: watcher.tab_id,
          full: false,
          max_chars: 20000,
        });
        const hash = digest(snapshot);
        if (hash !== watcher.lastDomHash) {
          watcher.lastDomHash = hash;
          const text = String(snapshot?.text ?? snapshot?.document?.text ?? '').slice(0, 2000);
          if (!(await emit(watcher, {
            kind: 'dom',
            url: snapshot?.url ?? null,
            title: snapshot?.title ?? null,
            hash,
            text_preview: text,
          }))) return;
        }
      } catch (error) {
        watcher.lastError = error.message;
        errors += 1;
      }
    }

    if (watcher.includeNetwork) {
      try {
        const list = rows(await broker.request('browser.network.list', { tab_id: watcher.tab_id, limit: 500 }));
        for (const row of list) {
          const key = networkKey(row);
          if (watcher.seenNetwork.has(key)) continue;
          watcher.seenNetwork.add(key);
          if (!(await emit(watcher, { kind: 'network', request: row }))) return;
        }
      } catch (error) {
        watcher.lastError = error.message;
        errors += 1;
      }
    }

    if (watcher.includeConsole) {
      try {
        const list = rows(await broker.request('browser.console', { tab_id: watcher.tab_id, level: 'debug', limit: 500 }));
        for (const row of list) {
          const key = consoleKey(row);
          if (watcher.seenConsole.has(key)) continue;
          watcher.seenConsole.add(key);
          if (!(await emit(watcher, { kind: 'console', entry: row }))) return;
        }
      } catch (error) {
        watcher.lastError = error.message;
        errors += 1;
      }
    }

    if (watcher.includeScreenshots && watcher.outputDir) {
      try {
        const shot = await broker.request('browser.screenshot', { tab_id: watcher.tab_id, full_page: false });
        if (shot?.data) {
          const file = `screenshots/${watcher.id}-${watcher.eventSeq + 1}.png`;
          await mkdir(path.join(watcher.outputDir, 'screenshots'), { recursive: true });
          await writeFile(path.join(watcher.outputDir, file), Buffer.from(shot.data, 'base64'));
          if (!(await emit(watcher, { kind: 'screenshot', path: file, mimeType: shot.mimeType ?? 'image/png' }))) return;
        }
      } catch (error) {
        watcher.lastError = error.message;
        errors += 1;
      }
    }

    watcher.errors = errors;
    if (errors >= 5) {
      watcher.running = false;
      watcher.reason = 'errors';
    }
  }

  async function loop(watcher) {
    watcher.running = true;
    while (watcher.running) {
      if (watcher.deadline && now() >= watcher.deadline) {
        watcher.running = false;
        watcher.reason = 'duration';
        break;
      }
      try {
        await poll(watcher);
      } catch (error) {
        watcher.lastError = error.message;
        watcher.errors += 1;
        if (watcher.errors >= 5) {
          watcher.running = false;
          watcher.reason = 'errors';
        }
      }
      if (!watcher.running) break;
      await new Promise((resolve) => setTimeout(resolve, watcher.intervalMs));
    }
    watcher.stoppedAt = now();
  }

  async function start(options = {}) {
    const tabId = options.tab_id;
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_watch_start requires a positive tab_id.');
    const mode = options.mode ?? 'polling';
    if (mode !== 'polling' && mode !== 'events') throw new Error('mode must be polling or events.');
    const intervalMs = options.interval_ms ?? 1000;
    if (!Number.isInteger(intervalMs) || intervalMs < 250 || intervalMs > 10000) throw new Error('interval_ms must be between 250 and 10000.');
    const durationMs = options.duration_ms ?? 0;
    if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 86400000) throw new Error('duration_ms must be between 0 and 86400000 (0 means until stopped).');
    const maxEvents = options.max_events ?? 1000;
    if (!Number.isInteger(maxEvents) || maxEvents < 10 || maxEvents > 10000) throw new Error('max_events must be between 10 and 10000.');
    const requestedOutputDir = options.output_dir ? path.resolve(outputRoot, options.output_dir) : null;
    const outputDir = requestedOutputDir
      ? (await resolveOutputPath(requestedOutputDir, {
        roots: allowedRoots,
        cwd: outputRoot,
        allowDirectory: true,
        label: 'Watcher output directory',
      })).realPath
      : null;

    const watcher = {
      id: `watch_${++sequence}`,
      mode,
      tab_id: tabId,
      intervalMs,
      durationMs,
      deadline: durationMs > 0 ? now() + durationMs : 0,
      includeDom: options.include_dom ?? true,
      includeNetwork: options.include_network ?? true,
      includeConsole: options.include_console ?? true,
      includeScreenshots: options.include_screenshots ?? false,
      outputDir,
      maxEvents,
      events: [],
      seenNetwork: new Set(),
      seenConsole: new Set(),
      eventSeq: 0,
      running: false,
      errors: 0,
      startedAt: now(),
      stoppedAt: null,
      reason: null,
      lastError: null,
      fileError: null,
      lastDomHash: null,
      overflow: false,
      persist: options.persist !== false,
      listener: null,
      timer: null,
    };
    watchers.set(watcher.id, watcher);
    if (mode === 'events') {
      if (typeof broker.on !== 'function' || typeof broker.off !== 'function') {
        throw new Error('The bridge does not support CDP event streaming.');
      }
      await broker.request('browser.watch.events_start', { tab_id: tabId });
      watcher.running = true;
      watcher.listener = (message) => {
        if (!watcher.running || message?.tab_id !== tabId) return;
        const kind = eventKind(message.method);
        if (kind === 'dom' && !watcher.includeDom) return;
        if (kind === 'network' && !watcher.includeNetwork) return;
        if (kind === 'console' && !watcher.includeConsole) return;
        watcher.lastTick = now();
        void emit(watcher, {
          kind,
          source: 'cdp',
          method: message.method,
          event: message.event ?? {},
        });
      };
      broker.on('browser_event', watcher.listener);
      persist(watcher);
      if (durationMs > 0) {
        watcher.timer = setTimeout(() => {
          watcher.running = false;
          watcher.reason = 'duration';
          watcher.stoppedAt = now();
        }, durationMs);
        watcher.timer.unref?.();
      }
      return summary(watcher);
    }
    void loop(watcher);
    persist(watcher);
    return summary(watcher);
  }

  function get(id) {
    const watcher = watchers.get(String(id));
    if (!watcher) throw new Error(`Unknown watcher_id: ${id}`);
    return watcher;
  }

  async function stop(id) {
    const watcher = get(id);
    watcher.running = false;
    watcher.reason ??= 'stopped';
    watcher.stoppedAt ??= now();
    if (watcher.mode === 'events') {
      if (watcher.timer) clearTimeout(watcher.timer);
      watcher.timer = null;
      if (watcher.listener) broker.off('browser_event', watcher.listener);
      watcher.listener = null;
      await broker.request('browser.watch.events_stop', { tab_id: watcher.tab_id }).catch(() => {});
    }
    persist(watcher);
    return summary(watcher);
  }

  function events(id, limit = 100) {
    const watcher = get(id);
    const count = Number.isInteger(limit) ? Math.min(watcher.events.length, Math.max(1, limit)) : Math.min(watcher.events.length, 100);
    return { watcher_id: watcher.id, count: watcher.events.length, events: watcher.events.slice(-count) };
  }

  function status(id) {
    return summary(get(id));
  }

  return { start, stop, events, status, list: () => [...watchers.values()].map(summary) };
}