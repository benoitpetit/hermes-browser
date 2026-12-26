import { assertStorageKvConfirmed, buildStorageKvExpression } from './storage-kv.mjs';
import { assertStorageOriginScope } from './cookie-policy.mjs';

/** MV3 storage KV command, composed into background.js dispatch. */
export function createStorageKvHandler({ getTab, sendCommand, isolatedContext } = {}) {
  for (const [name, dependency] of Object.entries({ getTab, sendCommand, isolatedContext })) {
    if (typeof dependency !== 'function') throw new TypeError(`${name} is required.`);
  }

  return {
    async run(tabId, params = {}) {
      assertStorageKvConfirmed(params.action, params.confirm);
      // tabId was resolved and attach-enforced by the matrix router above.
      const tab = await getTab(tabId);
      // SEC-11: bind storage KV to the attached tab origin. Storage KV runs in
      // the tab's own isolated world, so a cross-origin request is rejected.
      const origin = assertStorageOriginScope({ tabOrigin: tab.url, params, surface: 'browser.storage_kv' });
      // SEC-12: evaluate inside the existing isolated world (contextId) so
      // monkey-patched main-world page globals cannot forge storage results.
      const contextId = await isolatedContext(tabId);
      const result = await sendCommand(tabId, 'Runtime.evaluate', {
        expression: buildStorageKvExpression({
          storage: params.storage ?? 'local_storage',
          action: params.action,
          store: params.store,
          key: params.key,
          value: params.value,
          limit: params.limit ?? 100,
          maxChars: params.max_chars ?? 20000,
          redact: params.redact !== false,
        }),
        contextId,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result?.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'storage KV evaluation failed.');
      }
      const value = result?.result?.value;
      if (value && value.ok === false) throw new Error(value.error ?? 'storage KV failed.');
      return { tab_id: tabId, origin, ...value };
    },
  };
}
