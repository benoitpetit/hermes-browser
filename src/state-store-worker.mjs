import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { artifactHandshakeMatches } from './artifact-version.mjs';

const LEGACY_VERSION = 1;
const VERSION = 2;
const ALGORITHM = 'aes-256-gcm';
const identityReplacer = (_key, value) => value;

// REVIEW-3: domain-separated additional authenticated data binding the
// ciphertext to its collection. v2 envelopes are only decryptable under the
// collection name they were encrypted for; swapping collection files or
// forging the envelope collection field fails GCM authentication because the
// auth tag cannot be recomputed without the key.
function collectionAad(name) {
  return Buffer.from(`hermes-browser/state/v2/collection/${name}`, 'utf8');
}

function failure(code, version) {
  return {
    ok: false,
    error: {
      code,
      ...(version !== undefined ? { version } : {}),
    },
  };
}

function safeVersion(version) {
  if (typeof version === 'number' && Number.isFinite(version)) return version;
  if (typeof version === 'string' && /^[0-9]+$/.test(version)) return version;
  return null;
}

function keyFrom(request) {
  const key = Buffer.from(request.key);
  if (key.length !== 32) throw new Error('invalid key length');
  return key;
}

function encrypt(request) {
  try {
    const key = keyFrom(request);
    const plaintext = JSON.stringify(request.items, identityReplacer);
    if (plaintext === undefined) return failure('STATE_WRITE_FAILED');
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    // REVIEW-3: new writes are always the collection-bound v2 envelope.
    cipher.setAAD(collectionAad(request.name));
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const envelope = {
      version: VERSION,
      collection: request.name,
      updatedAt: request.updatedAt,
      algorithm: ALGORITHM,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    return { ok: true, value: { envelope: JSON.stringify(envelope, identityReplacer) } };
  } catch {
    return failure('STATE_WRITE_FAILED');
  }
}

function decrypt(request) {
  let envelope;
  try {
    envelope = JSON.parse(request.raw);
  } catch {
    return failure('STATE_MALFORMED_JSON');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return failure('STATE_MALFORMED_JSON');
  }
  const version = envelope.version;
  if (version !== LEGACY_VERSION && version !== VERSION) {
    return failure('STATE_UNSUPPORTED_VERSION', safeVersion(version));
  }
  // REVIEW-3: legacy v1 envelopes predate collection binding and keep
  // decrypting unchanged (backward compatibility; they migrate to v2 on the
  // next write). v2 envelopes must name the collection being read.
  const legacy = version === LEGACY_VERSION;
  if (!legacy && envelope.collection !== request.name) {
    return failure('STATE_DECRYPT_FAILED');
  }

  let plaintext;
  try {
    if (envelope.algorithm !== undefined && envelope.algorithm !== ALGORITHM) {
      throw new Error('unsupported algorithm');
    }
    const key = keyFrom(request);
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const data = Buffer.from(envelope.data, 'base64');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid authentication parameters');
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    if (!legacy) decipher.setAAD(collectionAad(request.name));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    // Wrong keys, modified ciphertext, and collection swaps are
    // intentionally indistinguishable.
    return failure('STATE_DECRYPT_FAILED');
  }

  let items;
  try {
    items = JSON.parse(plaintext);
  } catch {
    return failure('STATE_MALFORMED_JSON');
  }
  if (!Array.isArray(items)) return failure('STATE_NON_ARRAY_PLAINTEXT');
  return { ok: true, value: { items, legacy } };
}

// P7: artifact family/version handshake. The parent bundle stamps its
// compiled-in ARTIFACT_FAMILY/ARTIFACT_VERSION into workerData; this worker
// only operates when they match its own compiled-in identity. A mismatched
// (or missing) handshake fails closed BEFORE any state mutation: the refusal
// is posted as the ready response and no message handler is ever registered,
// so no encrypt/decrypt request can be processed under a skewed artifact.
// The refusal carries only safe structured codes — never paths, echoed
// versions, or key material.
if (!artifactHandshakeMatches(workerData)) {
  parentPort.postMessage({
    type: 'ready',
    ok: false,
    error: {
      code: 'STATE_WORKER_FAILED',
      causeCode: 'STATE_WORKER_VERSION_MISMATCH',
    },
  });
} else {
  parentPort.on('message', (request) => {
    let response;
    try {
      if (request.op === 'encrypt') response = encrypt(request);
      else if (request.op === 'decrypt') response = decrypt(request);
      else response = failure('STATE_WORKER_FAILED');
    } catch {
      response = failure('STATE_WORKER_FAILED');
    }
    parentPort.postMessage({ id: request.id, ...response });
  });

  parentPort.postMessage({ type: 'ready', ok: true });
}
