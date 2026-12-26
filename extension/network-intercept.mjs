/**
 * MV3 network intercept command, composed into background.js dispatch.
 *
 * The intercept state maps and lifecycle functions stay owned by
 * background.js (they are shared with the fetch-paused handler, the WS
 * recovery paths, and the detach cleanup); they are passed here by reference
 * so this handler operates on the exact same state.
 */
export function createNetworkInterceptHandler({
  resolveRoutedTabId,
  requireAttached,
  wsIntercepts,
  interceptRules,
  interceptEnabled,
  maxWsEvents,
  redactWsEvent,
  normalizeInterceptRule,
  enableFetchInterception,
  disableFetchInterception,
  installWsInterceptor,
  uninstallWsInterceptor,
} = {}) {
  for (const [name, dependency] of Object.entries({
    resolveRoutedTabId,
    requireAttached,
    redactWsEvent,
    normalizeInterceptRule,
    enableFetchInterception,
    disableFetchInterception,
    installWsInterceptor,
    uninstallWsInterceptor,
  })) {
    if (typeof dependency !== 'function') throw new TypeError(`${name} is required.`);
  }
  for (const [name, dependency] of Object.entries({ wsIntercepts, interceptRules })) {
    if (typeof dependency?.get !== 'function') throw new TypeError(`${name} is required.`);
  }
  if (typeof interceptEnabled?.has !== 'function') throw new TypeError('interceptEnabled is required.');
  if (!Number.isInteger(maxWsEvents)) throw new TypeError('maxWsEvents is required.');

  return {
    async run(method, params = {}) {
      const { tabId } = await resolveRoutedTabId(method, params);
      const action = params.action;
      if (action === 'list' || action === 'status') {
        const interceptor = wsIntercepts.get(tabId);
        return {
          tab_id: tabId,
          enabled: interceptEnabled.has(tabId),
          rules: interceptRules.get(tabId) ?? [],
          interceptor: interceptor
            ? { installed: true, session_id: interceptor.sessionId, binding_name: interceptor.bindingName, script_id: interceptor.scriptId, event_count: interceptor.events.length, rules: interceptor.rules }
            : { installed: false, event_count: 0, rules: [] },
        };
      }
      if (action === 'events') {
        requireAttached(tabId);
        const interceptor = wsIntercepts.get(tabId);
        const limit = Number.isInteger(params.limit) ? Math.min(maxWsEvents, Math.max(1, params.limit)) : 100;
        if (!interceptor) return { tab_id: tabId, count: 0, events: [] };
        const events = (params.redact === false ? interceptor.events : interceptor.events.map(redactWsEvent)).slice(-limit);
        return { tab_id: tabId, session_id: interceptor.sessionId, count: interceptor.events.length, events };
      }
      if (action === 'clear') {
        interceptRules.delete(tabId);
        await disableFetchInterception(tabId);
        await uninstallWsInterceptor(tabId);
        return { tab_id: tabId, enabled: false, rules: [], cleared: true, interceptor: { installed: false } };
      }
      if (action === 'remove') {
        if (!params.rule_id) throw new Error('remove requires rule_id.');
        const remaining = (interceptRules.get(tabId) ?? []).filter((rule) => rule.id !== String(params.rule_id));
        interceptRules.set(tabId, remaining);
        requireAttached(tabId);
        if (remaining.length === 0) await disableFetchInterception(tabId);
        const interceptor = await installWsInterceptor(tabId, remaining);
        return {
          tab_id: tabId,
          enabled: interceptEnabled.has(tabId),
          rules: remaining,
          removed: String(params.rule_id),
          interceptor: interceptor ? { installed: true, session_id: interceptor.session_id, event_count: 0 } : { installed: false, rule_count: 0 },
        };
      }
      if (action === 'set') {
        const rules = Array.isArray(params.rules) ? params.rules : [];
        if (rules.length < 1 || rules.length > 20) throw new Error('Provide between 1 and 20 intercept rules.');
        const normalized = rules.map((rule, index) => normalizeInterceptRule(rule, index));
        interceptRules.set(tabId, normalized);
        requireAttached(tabId);
        await enableFetchInterception(tabId);
        const interceptor = await installWsInterceptor(tabId, normalized);
        return {
          tab_id: tabId,
          enabled: true,
          rules: normalized,
          interceptor: interceptor
            ? { installed: true, session_id: interceptor.session_id, binding_name: interceptor.binding_name, script_id: interceptor.script_id, rule_count: interceptor.rules.length }
            : { installed: false, rule_count: 0 },
        };
      }
      throw new Error('browser_network_intercept action must be list, status, events, set, clear, or remove.');
    },
  };
}
