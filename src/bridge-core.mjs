export { redactUrl, redactBodyText, redactHeaders } from '../extension/helpers.mjs';

export function isExtensionOrigin(origin, extensionId) {
  return typeof origin === 'string'
    && /^[a-p]{32}$/.test(extensionId)
    && origin === `chrome-extension://${extensionId}`;
}

export function assertAttachedTab(tabId, attachedTabs) {
  if (!Number.isInteger(tabId) || tabId < 1) {
    throw new TypeError('Tab ID must be a positive integer.');
  }
  if (!(attachedTabs instanceof Set) || !attachedTabs.has(tabId)) {
    throw new Error(`Tab ${tabId} is not attached by the user.`);
  }
  return tabId;
}

export class RingBuffer {
  #items = [];

  constructor(capacity = 500) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new TypeError('Ring buffer capacity must be a positive integer.');
    }
    this.capacity = capacity;
  }

  push(item) {
    this.#items.unshift(item);
    if (this.#items.length > this.capacity) this.#items.length = this.capacity;
  }

  list(limit = this.capacity) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new TypeError('Limit must be a positive integer.');
    }
    return this.#items.slice(0, Math.min(limit, this.capacity));
  }

  clear() {
    this.#items.length = 0;
  }

  get size() {
    return this.#items.length;
  }
}
