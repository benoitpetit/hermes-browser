import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = 1;
const ALGORITHM = 'aes-256-gcm';

export class StateStoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StateStoreError';
    this.code = 'STATE_STORE_ERROR';
  }
}

export function resolveStateDir({ env = process.env, homeDirectory = os.homedir(), stateDir } = {}) {
  return path.resolve(stateDir ?? env.HERMES_BROWSER_STATE_DIR ?? path.join(homeDirectory, '.hermes', 'hermes-browser', 'state'));
}

function decodeKey(value) {
  const text = String(value).trim();
  const buffer = /^[0-9a-fA-F]{64}$/.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  if (buffer.length !== 32) throw new StateStoreError('HERMES_BROWSER_STATE_KEY must decode to 32 bytes (base64 or hex).');
  return buffer;
}

export function createStateStore({ dir = resolveStateDir(), env = process.env, key } = {}) {
  const stateDir = path.resolve(dir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);

  const keyFile = path.join(stateDir, 'state.key');
  let cachedKey = null;
  const loadKey = () => {
    if (cachedKey) return cachedKey;
    if (key) {
      const buffer = Buffer.from(key);
      if (buffer.length !== 32) throw new StateStoreError('State key must be 32 bytes.');
      cachedKey = buffer;
      return cachedKey;
    }
    if (env.HERMES_BROWSER_STATE_KEY) {
      cachedKey = decodeKey(env.HERMES_BROWSER_STATE_KEY);
      return cachedKey;
    }
    if (existsSync(keyFile)) {
      const stored = readFileSync(keyFile);
      if (stored.length !== 32) throw new StateStoreError('State key file must contain 32 bytes.');
      cachedKey = stored;
      return cachedKey;
    }
    const generated = randomBytes(32);
    try {
      writeFileSync(keyFile, generated, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      cachedKey = readFileSync(keyFile);
      if (cachedKey.length !== 32) throw new StateStoreError('State key file must contain 32 bytes.');
      return cachedKey;
    }
    chmodSync(keyFile, 0o600);
    cachedKey = generated;
    return cachedKey;
  };
  loadKey();

  const corruptions = [];
  const backupCorrupt = (filePath) => {
    const backup = `${filePath}.corrupt-${Date.now()}`;
    try {
      renameSync(filePath, backup);
      corruptions.push({ file: backup, at: new Date().toISOString() });
    } catch (error) {
      corruptions.push({ file: filePath, error: error.message, at: new Date().toISOString() });
    }
  };

  const encrypt = (plaintext) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, cachedKey, iv);
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      algorithm: ALGORITHM,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
  };

  const decrypt = (envelope) => {
    const decipher = createDecipheriv(ALGORITHM, cachedKey, Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8');
  };

  const parse = (raw) => {
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      return { corrupt: true };
    }
    if (envelope?.version !== VERSION) return { unsupported: envelope?.version ?? null };
    let items;
    try {
      items = JSON.parse(decrypt(envelope));
    } catch {
      return { corrupt: true };
    }
    return { items: Array.isArray(items) ? items : null };
  };

  const read = (name) => {
    const filePath = path.join(stateDir, `${name}.json`);
    let raw;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const result = parse(raw);
    if (result.corrupt) {
      backupCorrupt(filePath);
      return [];
    }
    if (result.unsupported !== undefined) {
      throw new StateStoreError(`Unsupported state version ${result.unsupported} for ${name}; expected ${VERSION}.`);
    }
    if (!result.items) {
      backupCorrupt(filePath);
      return [];
    }
    return result.items;
  };

  const write = (name, items) => {
    const filePath = path.join(stateDir, `${name}.json`);
    const envelope = {
      version: VERSION,
      collection: name,
      updatedAt: new Date().toISOString(),
      ...encrypt(JSON.stringify(items)),
    };
    const temp = path.join(stateDir, `.${name}.${randomBytes(8).toString('hex')}.tmp`);
    writeFileSync(temp, JSON.stringify(envelope), { mode: 0o600 });
    renameSync(temp, filePath);
    chmodSync(filePath, 0o600);
    return items;
  };

  const update = (name, mutator) => {
    const next = mutator(read(name));
    write(name, next);
    return next;
  };

  const clear = (name) => write(name, []);

  const collection = (name) => ({
    name,
    read: () => read(name),
    write: (items) => write(name, items),
    update: (mutator) => update(name, mutator),
    clear: () => clear(name),
  });

  return {
    dir: stateDir,
    jobs: collection('jobs'),
    recordings: collection('recordings'),
    watchers: collection('watchers'),
    health: () => ({ dir: stateDir, corruptions: [...corruptions] }),
  };
}