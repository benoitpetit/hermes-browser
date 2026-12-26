import { redactUrl } from './helpers.mjs';

// Canonical capture summarizers shared by the server runtime tracer and the
// deprecated MV3 browser.trace alias. Keeping one implementation prevents the
// extension from silently dropping the server's credential/query redaction.

export function summarizeCpuProfile(profile) {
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

export function summarizeTraceEvents(events) {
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

export function summarizeRuntimeCapture({ mode = 'cpu', profile, events } = {}) {
  return mode === 'trace'
    ? summarizeTraceEvents(Array.isArray(events) ? events : [])
    : summarizeCpuProfile(profile ?? {});
}
