import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertStorageKvConfirmed,
  buildStorageKvExpression,
  storageKv,
} from '../extension/storage-kv.mjs';

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
    clear: () => values.clear(),
    key: (index) => Array.from(values.keys())[index] ?? null,
    get length() { return values.size; },
    keys: () => Array.from(values.keys()),
  };
}

function fakeIndexedDB() {
  const databases = new Map([['kv-test', { version: 1, stores: new Map([['items', new Map()]]) }]]);
  const request = (result) => {
    const request_ = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      request_.result = result;
      request_.onsuccess?.();
    });
    return request_;
  };
  return {
    databases: async () => Array.from(databases, ([name, db]) => ({ name, version: db.version })),
    open(name, version) {
      const db = databases.get(name);
      const open_ = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        if (!db) {
          open_.error = new Error('database not found');
          open_.onerror?.();
          return;
        }
        open_.result = {
          objectStoreNames: {
            length: db.stores.size,
            contains: (storeName) => db.stores.has(storeName),
            [Symbol.iterator]: function* () { yield* db.stores.keys(); },
          },
          close() {},
          transaction(storeName) {
            const store = db.stores.get(storeName);
            if (!store) throw new Error(`missing store ${storeName}`);
            const objectStore = {
              getAllKeys: () => request(Array.from(store.keys())),
              get: (key) => request(store.has(key) ? store.get(key) : undefined),
              put: (value, key) => { store.set(key, value); return request(undefined); },
              delete: (key) => { store.delete(key); return request(undefined); },
            };
            const transaction = {
              objectStore: () => objectStore,
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() { if (transaction._done) return; transaction._done = true; transaction.onabort?.(); },
            };
            setTimeout(() => {
              if (!transaction._done) {
                transaction._done = true;
                transaction.oncomplete?.();
              }
            }, 0);
            return transaction;
          },
        };
        open_.onsuccess?.();
      });
      return open_;
    },
  };
}

async function run(params, env) {
  const factory = new Function('window', 'location', 'indexedDB', `return (${buildStorageKvExpression(params)});`);
  return factory(env.window, env.location, env.indexedDB);
}

function pageEnv({ localStorage, sessionStorage, indexedDB } = {}) {
  return {
    window: { localStorage: localStorage ?? memoryStorage(), sessionStorage: sessionStorage ?? memoryStorage() },
    location: { origin: 'https://example.test' },
    indexedDB,
  };
}

test('storage KV requires confirm for set and delete', () => {
  assert.throws(() => assertStorageKvConfirmed('set', false), /requires confirm: true/);
  assert.throws(() => assertStorageKvConfirmed('delete', undefined), /requires confirm: true/);
  assert.doesNotThrow(() => assertStorageKvConfirmed('set', true));
  assert.doesNotThrow(() => assertStorageKvConfirmed('get', false));
});

test('storage KV lists local/session keys and redacts sensitive key names', async () => {
  const storage = memoryStorage({ plain: 'hello', api_key: 'supersecret' });
  const result = await run({ storage: 'local_storage', action: 'keys', limit: 100 }, pageEnv({ localStorage: storage }));
  assert.equal(result.count, 2);
  assert.equal(result.returned, 2);
  assert.equal(result.keys.length, 2);
  assert.ok(result.keys.some((entry) => entry.key === 'plain'));
  assert.ok(result.keys.some((entry) => entry.key === '[REDACTED]' && entry.reason === 'sensitive_key'));
  assert.doesNotMatch(JSON.stringify(result), /supersecret/);

  const raw = await run({ storage: 'local_storage', action: 'keys', limit: 100, redact: false }, pageEnv({ localStorage: storage }));
  assert.ok(raw.keys.some((entry) => entry.key === 'api_key' && entry.size === 11));
});

test('storage KV gets, truncates, and deletes local/session values', async () => {
  const storage = memoryStorage({ plain: 'hello world', api_key: 'supersecret' });
  const env = pageEnv({ localStorage: storage });

  const get = await run({ storage: 'local_storage', action: 'get', key: 'plain' }, env);
  assert.equal(get.found, true);
  assert.equal(get.value, 'hello world');
  assert.equal(get.redacted, false);

  const truncated = await run({ storage: 'local_storage', action: 'get', key: 'plain', maxChars: 5 }, env);
  assert.equal(truncated.value, 'hello');
  assert.equal(truncated.truncated, true);

  const secret = await run({ storage: 'local_storage', action: 'get', key: 'api_key' }, env);
  assert.equal(secret.value, '[REDACTED]');
  assert.equal(secret.redacted, true);
  assert.equal(secret.reason, 'sensitive_key');

  const raw = await run({ storage: 'local_storage', action: 'get', key: 'api_key', redact: false }, env);
  assert.equal(raw.value, 'supersecret');
  assert.equal(raw.redacted, false);

  const missing = await run({ storage: 'local_storage', action: 'get', key: 'missing' }, env);
  assert.equal(missing.found, false);

  const deleted = await run({ storage: 'local_storage', action: 'delete', key: 'plain' }, env);
  assert.equal(deleted.existed, true);
  assert.equal(deleted.deleted, true);
  assert.equal((await run({ storage: 'local_storage', action: 'get', key: 'plain' }, env)).found, false);

  const missingDelete = await run({ storage: 'local_storage', action: 'delete', key: 'missing' }, env);
  assert.equal(missingDelete.existed, false);
  assert.equal(missingDelete.deleted, false);

  const session = await run({ storage: 'session_storage', action: 'set', key: 'state-value', value: 'state-data' }, env);
  assert.equal(session.written, true);
  assert.equal((await run({ storage: 'session_storage', action: 'get', key: 'state-value' }, env)).value, 'state-data');
});

test('storage KV stores and reads IndexedDB records, including JSON and redaction', async () => {
  const env = pageEnv({ indexedDB: fakeIndexedDB() });
  const seeded = await run({ storage: 'indexeddb', action: 'set', store: 'items', key: 'key-1', value: '{"hello":"world"}' }, env);
  assert.equal(seeded.written, true);
  assert.equal(seeded.store, 'items');

  const got = await run({ storage: 'indexeddb', action: 'get', store: 'items', key: 'key-1' }, env);
  assert.equal(got.found, true);
  assert.deepEqual(got.value, { hello: 'world' });
  assert.equal(got.value_kind, 'json');
  assert.equal(got.redacted, false);

  const listed = await run({ storage: 'indexeddb', action: 'keys', store: 'items' }, env);
  assert.equal(listed.stores.length, 1);
  assert.equal(listed.stores[0].key_count, 1);
  assert.deepEqual(listed.keys.map((entry) => entry.key), ['key-1']);

  await run({ storage: 'indexeddb', action: 'set', store: 'items', key: 'api_key', value: 'supersecret' }, env);
  const listedWithSecret = await run({ storage: 'indexeddb', action: 'keys', store: 'items' }, env);
  assert.ok(listedWithSecret.keys.some((entry) => entry.key === '[REDACTED]' && entry.reason === 'sensitive_key'));
  const redacted = await run({ storage: 'indexeddb', action: 'get', store: 'items', key: 'api_key' }, env);
  assert.equal(redacted.value, '[REDACTED]');
  assert.equal(redacted.redacted, true);
  assert.equal(redacted.reason, 'sensitive_key');

  const raw = await run({ storage: 'indexeddb', action: 'get', store: 'items', key: 'api_key', redact: false }, env);
  assert.equal(raw.value, 'supersecret');

  const deleted = await run({ storage: 'indexeddb', action: 'delete', store: 'items', key: 'key-1' }, env);
  assert.equal(deleted.deleted, true);
  assert.equal((await run({ storage: 'indexeddb', action: 'get', store: 'items', key: 'key-1' }, env)).found, false);
});

test('storage KV expression is valid and preserves hostile-looking key text', async () => {
  const expression = buildStorageKvExpression({ storage: 'local_storage', action: 'get', key: "a'; throw new Error('x'); //" });
  assert.match(expression, /^\(async function storageKv/);
  const env = pageEnv({ localStorage: memoryStorage({ "a'; throw new Error('x'); //": 'safe' }) });
  const result = await evalExpression(expression, env);
  assert.equal(result.value, 'safe');
});

async function evalExpression(expression, env) {
  const factory = new Function('window', 'location', 'indexedDB', `return (${expression});`);
  return factory(env.window, env.location, env.indexedDB);
}

test('storage KV module exports the same function used by the page expression', () => {
  assert.equal(typeof storageKv, 'function');
  assert.match(buildStorageKvExpression({ storage: 'local_storage', action: 'keys' }), /storageKv/);
});