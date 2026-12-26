export const MAX_BRIDGE_RESPONSE_CHARS = 8_000_000;
export const MAX_BRIDGE_RESPONSE_BYTES = 8_000_000;
// REL-13 ratified bookmark bound (docs/correction-plan.md section 2,
// "Bookmarks" row): 10,000 flattened entries. Exported here so
// extension/bookmarks.mjs and its tests share ONE constant with the bridge
// transport bounds above instead of duplicating inconsistent values; the
// server-side twin is BOOKMARK_MAX_ENTRIES in src/bookmark-tools.mjs.
export const MAX_BOOKMARK_LIST_ENTRIES = 10_000;

// SEC-13 extension-side handshake proof: HMAC-SHA256 keyed with the UTF-8
// bytes of the 64-char hex pairing token over the UTF-8 bytes of the
// server's single-use 64-char hex nonce, computed with crypto.subtle. This
// must agree byte-for-byte with computeBridgeProof in src/bridge-auth.mjs
// (pinned by cross-implementation tests). The raw token is used ONLY as the
// local HMAC key: it never appears in the subprotocol, URL, or any frame.
export async function computeBridgeProof(pairingToken, nonce) {
  if (typeof pairingToken !== 'string' || !/^[0-9a-f]{64}$/.test(pairingToken)) {
    throw new TypeError('computeBridgeProof requires a 64-lowercase-hex pairing token.');
  }
  if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) {
    throw new TypeError('computeBridgeProof requires a 64-lowercase-hex nonce.');
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(pairingToken),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(nonce));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function utf8Length(value) {
  let bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0);
    if (point <= 0x7f) bytes += 1;
    else if (point <= 0x7ff) bytes += 2;
    else if (point <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function fallbackMessage(message, code, error) {
  if (message?.type === 'response' && typeof message.id === 'string') {
    return { type: 'response', id: message.id, ok: false, code, error };
  }
  return {
    type: 'browser_event',
    tab_id: Number.isInteger(message?.tab_id) ? message.tab_id : null,
    method: 'Hermes.responseTooLarge',
    at: Date.now(),
    event: { original_method: String(message?.method ?? 'unknown').slice(0, 120), code },
  };
}

function sendFallback(socket, message, code, error) {
  // Fallbacks contain no result payload, URL, title, header or page data.
  socket.send(JSON.stringify(fallbackMessage(message, code, error)));
  return false;
}

export function sendBridgeMessage(socket, message, options = {}) {
  const maxChars = options.maxChars ?? MAX_BRIDGE_RESPONSE_CHARS;
  const maxBytes = options.maxBytes ?? MAX_BRIDGE_RESPONSE_BYTES;
  if (!Number.isInteger(maxChars) || maxChars < 1 || !Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('Bridge transfer bounds must be positive integers.');
  }
  if (!socket || socket.readyState !== 1) return false;
  let serialized;
  try {
    serialized = JSON.stringify(message);
    if (typeof serialized !== 'string') throw new TypeError('Message is not JSON serializable.');
  } catch {
    return sendFallback(socket, message, 'BRIDGE_SERIALIZATION_FAILED', 'Browser response could not be serialized safely.');
  }
  if (serialized.length <= maxChars && utf8Length(serialized) <= maxBytes) {
    socket.send(serialized);
    return true;
  }
  return sendFallback(
    socket,
    message,
    'BRIDGE_RESPONSE_TOO_LARGE',
    `Browser response exceeds the ${maxChars}-character/${maxBytes}-byte transfer limit.`,
  );
}
