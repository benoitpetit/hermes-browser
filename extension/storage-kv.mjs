export function assertStorageKvConfirmed(action, confirm) {
  if (action === 'set' || action === 'delete') {
    if (confirm !== true) throw new Error(`browser_storage action ${action} requires confirm: true.`);
  }
}

export async function storageKv(params) {
  const storage = params.storage;
  const action = params.action;
  const store = params.store;
  const key = params.key;
  const value = params.value;
  const limit = Math.min(1000, Math.max(1, Number.isFinite(params.limit) ? Math.trunc(params.limit) : 100));
  const maxChars = Math.min(200000, Math.max(1, Number.isFinite(params.maxChars) ? Math.trunc(params.maxChars) : 20000));
  const redact = params.redact !== false;
  const sensitive = /(?:token|secret|password|passwd|session|auth|cookie|credential|api[_-]?key|private[_-]?key|signature)/i;
  const isSensitive = (text) => sensitive.test(String(text ?? ''));
  const safeStringify = (input) => {
    const seen = new WeakSet();
    return JSON.stringify(input, (key, item) => {
      if (typeof item === 'number' && !Number.isFinite(item)) return String(item);
      if (typeof item === 'bigint') return item.toString();
      if (item && typeof item === 'object') {
        if (seen.has(item)) return '[Circular]';
        seen.add(item);
      }
      return item;
    });
  };
  const truncateText = (text) => {
    const value = String(text);
    if (value.length <= maxChars) return { value, truncated: false, chars: value.length };
    return { value: value.slice(0, maxChars), truncated: true, chars: value.length };
  };
  const base64Bytes = (bytes) => {
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
  };
  const encodeKey = (input) => {
    if (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') return input;
    if (input instanceof Date) return input.toISOString();
    if (input instanceof ArrayBuffer) return { kind: 'binary', encoding: 'base64', value: base64Bytes(new Uint8Array(input)), truncated: false };
    if (ArrayBuffer.isView(input)) {
      return {
        kind: 'binary',
        encoding: 'base64',
        value: base64Bytes(new Uint8Array(input.buffer, input.byteOffset, input.byteLength)),
        truncated: false,
      };
    }
    return safeStringify(input);
  };
  const encodeValue = (input) => {
    if (input === undefined) return { kind: 'undefined', value: null, truncated: false };
    if (typeof input === 'string') return { kind: 'string', ...truncateText(input) };
    if (input === null || typeof input === 'number' || typeof input === 'boolean') {
      return { kind: String(typeof input), value: input, truncated: false };
    }
    if (input instanceof Date) return { kind: 'date', value: input.toISOString(), truncated: false };
    if (input instanceof ArrayBuffer) {
      const encoded = base64Bytes(new Uint8Array(input));
      return { kind: 'binary', encoding: 'base64', value: encoded.slice(0, maxChars), truncated: encoded.length > maxChars };
    }
    if (ArrayBuffer.isView(input)) {
      const encoded = base64Bytes(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      return { kind: 'binary', encoding: 'base64', value: encoded.slice(0, maxChars), truncated: encoded.length > maxChars };
    }
    if (input instanceof Map) {
      return { kind: 'map', value: Array.from(input.entries()).map(([entryKey, entryValue]) => [encodeKey(entryKey), encodeValue(entryValue).value]), truncated: false };
    }
    if (input instanceof Set) {
      return { kind: 'set', value: Array.from(input).map((entry) => encodeValue(entry).value), truncated: false };
    }
    try {
      return { kind: 'json', value: JSON.parse(safeStringify(input)), truncated: false };
    } catch {
      return { kind: 'unsupported', ...truncateText(safeStringify(input)) };
    }
  };
  const parseIndexedValue = (input) => {
    if (typeof input !== 'string') return input;
    const text = input.trim();
    if (!text.startsWith('{') && !text.startsWith('[')) return input;
    try {
      return JSON.parse(text);
    } catch {
      return input;
    }
  };
  const requestToPromise = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
  const transactionComplete = (transaction) => new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted.'));
  });
  const openDatabase = (name, version) => new Promise((resolve, reject) => {
    const request = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
    request.onupgradeneeded = () => {};
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed.'));
    request.onblocked = () => reject(new Error('IndexedDB open blocked by another connection.'));
  });

  if (storage === 'local_storage' || storage === 'session_storage') {
    const area = storage === 'local_storage' ? window.localStorage : window.sessionStorage;
    if (action === 'keys') {
      const all = Array.from({ length: area.length }, (_, index) => area.key(index)).filter((entryKey) => entryKey !== null);
      const entries = all.slice(0, limit).map((entryKey) => {
        const size = (area.getItem(entryKey) ?? '').length;
        if (redact && isSensitive(entryKey)) return { key: '[REDACTED]', size, redacted: true, reason: 'sensitive_key' };
        return { key: entryKey, size, redacted: false, reason: null };
      });
      return { storage, action, origin: location.origin, count: all.length, returned: entries.length, truncated: all.length > entries.length, limit, keys: entries };
    }
    if (action === 'get') {
      if (key === undefined || key === null || key === '') throw new Error('storage_kv get requires key.');
      const raw = area.getItem(key);
      if (raw === null) return { storage, action, origin: location.origin, key, found: false };
      const sensitiveKey = isSensitive(key);
      const sensitiveValue = isSensitive(raw);
      const shouldRedact = redact && (sensitiveKey || sensitiveValue);
      const value = raw.length > maxChars ? raw.slice(0, maxChars) : raw;
      return {
        storage,
        action,
        origin: location.origin,
        key,
        found: true,
        value: shouldRedact ? '[REDACTED]' : value,
        redacted: shouldRedact === true,
        reason: shouldRedact ? (sensitiveKey ? 'sensitive_key' : 'sensitive_value') : null,
        truncated: raw.length > maxChars,
        chars: raw.length,
      };
    }
    if (action === 'set') {
      if (key === undefined || key === null || key === '') throw new Error('storage_kv set requires key.');
      if (value === undefined || value === null) throw new Error('storage_kv set requires value.');
      const text = String(value);
      area.setItem(key, text);
      return { storage, action, origin: location.origin, key, written: true, chars: text.length };
    }
    if (action === 'delete') {
      if (key === undefined || key === null || key === '') throw new Error('storage_kv delete requires key.');
      const existed = area.getItem(key) !== null;
      area.removeItem(key);
      return { storage, action, origin: location.origin, key, existed, deleted: existed };
    }
    throw new Error(`Unsupported storage_kv action: ${action}`);
  }

  if (storage === 'indexeddb') {
    if (action === 'set' && !store) throw new Error('storage_kv set on indexeddb requires store.');
    if ((action === 'get' || action === 'delete') && !store) throw new Error(`storage_kv ${action} on indexeddb requires store.`);
    if ((action === 'get' || action === 'delete') && (key === undefined || key === null || key === '')) {
      throw new Error(`storage_kv ${action} on indexeddb requires key.`);
    }
    const databases = await indexedDB.databases?.();
    if (!Array.isArray(databases)) throw new Error('indexedDB.databases() is unavailable in this context.');
    const result = {
      storage,
      action,
      origin: location.origin,
      databases: [],
      stores: [],
      keys: [],
      found: false,
      written: false,
      deleted: false,
      note: action === 'keys' && !store ? 'Provide store to list keys in one object store.' : null,
    };
    for (const info of databases) {
      const database = await openDatabase(info.name, info.version);
      try {
        for (const storeName of Array.from(database.objectStoreNames)) {
          if (action !== 'keys' && storeName !== store) continue;
          if (action === 'keys' && store && storeName !== store) continue;
          const readWrite = action === 'set' || action === 'delete';
          const transaction = database.transaction(storeName, readWrite ? 'readwrite' : 'readonly');
          const objectStore = transaction.objectStore(storeName);
          try {
            if (action === 'keys') {
              const keys = await requestToPromise(objectStore.getAllKeys());
              for (const entryKey of keys.slice(0, limit)) {
                const encodedKey = encodeKey(entryKey);
                const sensitiveKey = redact && isSensitive(String(encodedKey));
                result.keys.push({
                  store: storeName,
                  key: sensitiveKey ? '[REDACTED]' : encodedKey,
                  redacted: sensitiveKey,
                  reason: sensitiveKey ? 'sensitive_key' : null,
                });
              }
              result.stores.push({ store: storeName, key_count: keys.length });
              result.databases.push({ name: info.name, version: info.version });
            } else if (action === 'get') {
              const record = await requestToPromise(objectStore.get(key));
              if (record !== undefined) {
                result.found = true;
                result.store = storeName;
                result.key = encodeKey(key);
                const encoded = encodeValue(record);
                const sensitiveKey = isSensitive(String(key));
                const sensitiveValue = isSensitive(encoded.kind === 'binary' ? encoded.value : safeStringify(record));
                const shouldRedact = redact && (sensitiveKey || sensitiveValue);
                result.value = shouldRedact ? '[REDACTED]' : encoded.value;
                result.value_kind = encoded.kind;
                result.truncated = encoded.truncated === true;
                result.redacted = shouldRedact === true;
                result.reason = shouldRedact ? (sensitiveKey ? 'sensitive_key' : 'sensitive_value') : null;
                result.databases.push({ name: info.name, version: info.version });
              }
            } else if (action === 'delete') {
              await requestToPromise(objectStore.delete(key));
              await transactionComplete(transaction);
              result.found = true;
              result.deleted = true;
              result.store = storeName;
              result.key = encodeKey(key);
              result.databases.push({ name: info.name, version: info.version });
            } else if (action === 'set') {
              await requestToPromise(objectStore.put(parseIndexedValue(value), key));
              await transactionComplete(transaction);
              result.written = true;
              result.store = storeName;
              result.key = encodeKey(key);
              result.databases.push({ name: info.name, version: info.version });
            }
          } catch (error) {
            try { transaction.abort(); } catch {}
            throw error;
          }
        }
      } finally {
        database.close();
      }
    }
    return result;
  }

  throw new Error(`Unsupported storage: ${storage}`);
}

export const STORAGE_KV_FUNCTION_SOURCE = storageKv.toString();

export function buildStorageKvExpression(params) {
  return `(${STORAGE_KV_FUNCTION_SOURCE})(${JSON.stringify(params)})`;
}