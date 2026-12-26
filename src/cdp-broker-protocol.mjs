export const CDP_BROKER_FAMILY = 'hermes-browser-cdp-broker';
export const CDP_BROKER_VERSION = '1';
export const CDP_BROKER_HEADER = 'x-hermes-cdp-broker';
export const CDP_BROKER_PROOF_PATH = '/hermes-cdp-broker/proof';
export const CDP_BROKER_PROTOCOL = 'hermes-cdp-v1';

/** Public, non-secret proof used before any credential is sent to an endpoint. */
export function cdpBrokerProofBody() {
  return { family: CDP_BROKER_FAMILY, version: CDP_BROKER_VERSION };
}

export function isCdpBrokerProofBody(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const keys = Object.keys(candidate).sort();
  return keys.length === 2
    && keys[0] === 'family'
    && keys[1] === 'version'
    && candidate.family === CDP_BROKER_FAMILY
    && candidate.version === CDP_BROKER_VERSION;
}

export function isCdpBrokerProofHeaders(headers) {
  if (!headers) return false;
  const value = typeof headers.get === 'function'
    ? headers.get(CDP_BROKER_HEADER)
    : headers[CDP_BROKER_HEADER] ?? headers[CDP_BROKER_HEADER.toLowerCase()];
  return value === CDP_BROKER_VERSION;
}
