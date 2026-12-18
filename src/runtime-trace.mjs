import { WebSocket } from 'ws';
import { redactUrl } from '../extension/helpers.mjs';

const endpoint = () => (process.env.HERMES_BROWSER_REMOTE_DEBUG_URL ?? 'http://127.0.0.1:9222').replace(/\/+$/, '');

function summarizeCpuProfile(profile) {
  const nodes = new Map((profile.nodes ?? []).map((node) => [node.id, node]));
  const totals = new Map();
  for (const node of profile.nodes ?? []) {
    const frame = node.callFrame ?? {};
    const key = `${String(frame.functionName || '(anonymous)')}\u0000${String(frame.url || '')}\u0000${String(frame.lineNumber ?? '')}`;
    const entry = totals.get(key) ?? {
      function: String(frame.functionName || '(anonymous)').slice(0, 200),
      url: redactUrl(String(frame.url || '')).slice(0, 500),
      line: Number(frame.lineNumber ?? 0),
      hits: 0,
    };
    entry.hits += Number(node.hitCount ?? 0);
    totals.set(key, entry);
  }
  return {
    samples_count: Array.isArray(profile.samples) ? profile.samples.length : 0,
    node_count: nodes.size,
    top_functions: [...totals.values()].sort((a, b) => b.hits - a.hits).slice(0, 20),
  };
}

function summarizeTraceEvents(events) {
  const counts = new Map();
  for (const event of events) {
    const name = String(event?.name ?? '').slice(0, 120);
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return {
    event_count: events.length,
    top_events: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, count })),
  };
}

async function pageTargetFor(tabUrl, tabTitle) {
  let targets;
  try {
    const response = await fetch(`${endpoint()}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    targets = await response.json();
  } catch (error) {
    throw new Error(`browser_trace requires Chrome remote debugging at ${endpoint()} (--remote-debugging-port=9222). ${error instanceof Error ? error.message : String(error)}`);
  }
  const pages = (Array.isArray(targets) ? targets : []).filter((target) => target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string');
  const byUrl = tabUrl ? pages.filter((target) => target.url === tabUrl) : [];
  const candidates = byUrl.length ? byUrl : pages.filter((target) => tabTitle && target.title === tabTitle);
  const target = candidates.sort((a, b) => Number(b.selected ?? false) - Number(a.selected ?? false))[0] ?? (pages.length === 1 ? pages[0] : null);
  if (!target) throw new Error('Could not match the selected tab to a Chrome remote-debugging page target. Make sure Chrome exposes the selected page target.');
  return target;
}

export async function openPageSession(tabUrl, tabTitle, timeoutMs = 5000) {
  const target = await pageTargetFor(tabUrl, tabTitle);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Page CDP connect timeout')), timeoutMs);
    socket.once('open', () => { clearTimeout(timer); resolve(); });
    socket.once('error', (error) => { clearTimeout(timer); reject(new Error(`Page CDP connect failed: ${error.message}`)); });
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  socket.on('message', (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message} (${message.error.code ?? 'CDP error'})`));
      else resolve(message.result ?? {});
      return;
    }
    if (message.method) {
      for (const listener of listeners.get(message.method) ?? []) listener(message.params ?? {});
    }
  });
  socket.on('close', () => {
    for (const { reject } of pending.values()) reject(new Error('Page CDP connection closed.'));
    pending.clear();
  });
  return {
    target,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, listener) {
      const set = listeners.get(method) ?? new Set();
      set.add(listener);
      listeners.set(method, set);
    },
    close() { try { socket.close(); } catch {} },
  };
}

export function createRuntimeTracer() {
  const sessions = new Map();

  return {
    async start({ tab_id: tabId, tab, mode = 'cpu', sampling_interval_us: intervalUs, categories } = {}) {
      if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
      if (sessions.has(tabId)) throw new Error('A trace is already active for this tab. Stop it before starting another.');
      const traceMode = mode === 'trace' ? 'trace' : 'cpu';
      const session = {
        mode: traceMode,
        startedAt: Date.now(),
        chunks: [],
        complete: false,
        waiters: [],
        cdp: null,
        categories: null,
      };
      sessions.set(tabId, session);
      try {
        session.cdp = await openPageSession(tab?.url, tab?.title);
        if (traceMode === 'cpu') {
          await session.cdp.send('Profiler.enable');
          const interval = Math.min(1000000, Math.max(100, Math.round(Number(intervalUs ?? 1000))));
          await session.cdp.send('Profiler.setSamplingInterval', { interval });
          await session.cdp.send('Profiler.start');
        } else {
          session.categories = String(categories ?? 'devtools.timeline,v8.execute').slice(0, 500);
          session.cdp.on('Tracing.dataCollected', (params) => {
            for (const item of params.value ?? []) {
              if (session.chunks.length >= 50000) break;
              session.chunks.push(item);
            }
          });
          session.cdp.on('Tracing.tracingComplete', () => {
            session.complete = true;
            for (const resolve of session.waiters.splice(0)) resolve();
          });
          await session.cdp.send('Tracing.start', { categories: session.categories, transferMode: 'ReportEvents' });
        }
      } catch (error) {
        session.cdp?.close();
        sessions.delete(tabId);
        throw error;
      }
      return { tab_id: tabId, active: true, mode: traceMode, started_at: session.startedAt };
    },

    async stop({ tab_id: tabId } = {}) {
      if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
      const session = sessions.get(tabId);
      if (!session) throw new Error('No active trace for this tab. Start one with browser_trace action start.');
      const durationMs = Date.now() - session.startedAt;
      try {
        if (session.mode === 'cpu') {
          const { profile } = await session.cdp.send('Profiler.stop');
          await session.cdp.send('Profiler.disable').catch(() => {});
          return { tab_id: tabId, mode: 'cpu', active: false, duration_ms: durationMs, ...summarizeCpuProfile(profile ?? {}) };
        }
        await session.cdp.send('Tracing.end');
        if (!session.complete) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 5000);
            session.waiters.push(() => { clearTimeout(timer); resolve(); });
          });
        }
        return {
          tab_id: tabId,
          mode: 'trace',
          active: false,
          duration_ms: durationMs,
          completed: session.complete,
          categories: session.categories,
          ...summarizeTraceEvents(session.chunks),
        };
      } finally {
        session.cdp?.close();
        sessions.delete(tabId);
      }
    },

    async status({ tab_id: tabId } = {}) {
      if (!Number.isInteger(tabId) || tabId < 1) throw new Error('browser_trace requires a tab_id.');
      const session = sessions.get(tabId);
      if (!session) return { tab_id: tabId, active: false };
      return {
        tab_id: tabId,
        active: true,
        mode: session.mode,
        started_at: session.startedAt,
        events: session.mode === 'trace' ? session.chunks.length : undefined,
      };
    },
  };
}
