// src/state-store-worker.mjs
var import_node_crypto = require("node:crypto");
var import_node_worker_threads = require("node:worker_threads");

// src/artifact-version.mjs
var ARTIFACT_FAMILY = "hermes-browser";
var ARTIFACT_VERSION = "0.2.16";
function artifactHandshakeMatches(candidate) {
  return Boolean(candidate) && typeof candidate === "object" && candidate.artifactFamily === ARTIFACT_FAMILY && candidate.artifactVersion === ARTIFACT_VERSION;
}

// src/state-store-worker.mjs
var LEGACY_VERSION = 1;
var VERSION = 2;
var ALGORITHM = "aes-256-gcm";
var identityReplacer = (_key, value) => value;
function collectionAad(name) {
  return Buffer.from(`hermes-browser/state/v2/collection/${name}`, "utf8");
}
function failure(code, version) {
  return {
    ok: false,
    error: {
      code,
      ...version !== void 0 ? { version } : {}
    }
  };
}
function safeVersion(version) {
  if (typeof version === "number" && Number.isFinite(version)) return version;
  if (typeof version === "string" && /^[0-9]+$/.test(version)) return version;
  return null;
}
function keyFrom(request) {
  const key = Buffer.from(request.key);
  if (key.length !== 32) throw new Error("invalid key length");
  return key;
}
function encrypt(request) {
  try {
    const key = keyFrom(request);
    const plaintext = JSON.stringify(request.items, identityReplacer);
    if (plaintext === void 0) return failure("STATE_WRITE_FAILED");
    const iv = (0, import_node_crypto.randomBytes)(12);
    const cipher = (0, import_node_crypto.createCipheriv)(ALGORITHM, key, iv);
    cipher.setAAD(collectionAad(request.name));
    const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const envelope = {
      version: VERSION,
      collection: request.name,
      updatedAt: request.updatedAt,
      algorithm: ALGORITHM,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64")
    };
    return { ok: true, value: { envelope: JSON.stringify(envelope, identityReplacer) } };
  } catch {
    return failure("STATE_WRITE_FAILED");
  }
}
function decrypt(request) {
  let envelope;
  try {
    envelope = JSON.parse(request.raw);
  } catch {
    return failure("STATE_MALFORMED_JSON");
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return failure("STATE_MALFORMED_JSON");
  }
  const version = envelope.version;
  if (version !== LEGACY_VERSION && version !== VERSION) {
    return failure("STATE_UNSUPPORTED_VERSION", safeVersion(version));
  }
  const legacy = version === LEGACY_VERSION;
  if (!legacy && envelope.collection !== request.name) {
    return failure("STATE_DECRYPT_FAILED");
  }
  let plaintext;
  try {
    if (envelope.algorithm !== void 0 && envelope.algorithm !== ALGORITHM) {
      throw new Error("unsupported algorithm");
    }
    const key = keyFrom(request);
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const data = Buffer.from(envelope.data, "base64");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("invalid authentication parameters");
    const decipher = (0, import_node_crypto.createDecipheriv)(ALGORITHM, key, iv);
    if (!legacy) decipher.setAAD(collectionAad(request.name));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return failure("STATE_DECRYPT_FAILED");
  }
  let items;
  try {
    items = JSON.parse(plaintext);
  } catch {
    return failure("STATE_MALFORMED_JSON");
  }
  if (!Array.isArray(items)) return failure("STATE_NON_ARRAY_PLAINTEXT");
  return { ok: true, value: { items, legacy } };
}
if (!artifactHandshakeMatches(import_node_worker_threads.workerData)) {
  import_node_worker_threads.parentPort.postMessage({
    type: "ready",
    ok: false,
    error: {
      code: "STATE_WORKER_FAILED",
      causeCode: "STATE_WORKER_VERSION_MISMATCH"
    }
  });
} else {
  import_node_worker_threads.parentPort.on("message", (request) => {
    let response;
    try {
      if (request.op === "encrypt") response = encrypt(request);
      else if (request.op === "decrypt") response = decrypt(request);
      else response = failure("STATE_WORKER_FAILED");
    } catch {
      response = failure("STATE_WORKER_FAILED");
    }
    import_node_worker_threads.parentPort.postMessage({ id: request.id, ...response });
  });
  import_node_worker_threads.parentPort.postMessage({ type: "ready", ok: true });
}
