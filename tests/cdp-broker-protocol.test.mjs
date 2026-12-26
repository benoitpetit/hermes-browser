import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CDP_BROKER_FAMILY,
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
  cdpBrokerProofBody,
  isCdpBrokerProofBody,
  isCdpBrokerProofHeaders,
} from '../src/cdp-broker-protocol.mjs';

test('SEC-08 broker proof has a fixed public family/version and no credential material', () => {
  assert.equal(CDP_BROKER_FAMILY, 'hermes-browser-cdp-broker');
  assert.equal(CDP_BROKER_VERSION, '1');
  assert.equal(CDP_BROKER_HEADER, 'x-hermes-cdp-broker');
  assert.equal(CDP_BROKER_PROOF_PATH, '/hermes-cdp-broker/proof');
  assert.equal(CDP_BROKER_PROTOCOL, 'hermes-cdp-v1');
  assert.deepEqual(cdpBrokerProofBody(), { family: CDP_BROKER_FAMILY, version: CDP_BROKER_VERSION });
  assert.equal(JSON.stringify(cdpBrokerProofBody()).includes('credential'), false);
});

test('SEC-08 broker proof body rejects missing, foreign, and wrong-version identities', () => {
  assert.equal(isCdpBrokerProofBody(cdpBrokerProofBody()), true);
  for (const candidate of [null, {}, { family: CDP_BROKER_FAMILY }, { family: 'native-chrome', version: '1' }, { family: CDP_BROKER_FAMILY, version: '2' }]) {
    assert.equal(isCdpBrokerProofBody(candidate), false);
  }
});

test('SEC-08 broker proof headers are case-insensitive and exact', () => {
  const headers = new Headers({ [CDP_BROKER_HEADER]: CDP_BROKER_VERSION });
  assert.equal(isCdpBrokerProofHeaders(headers), true);
  assert.equal(isCdpBrokerProofHeaders(new Headers({ [CDP_BROKER_HEADER]: '2' })), false);
  assert.equal(isCdpBrokerProofHeaders(new Headers()), false);
});
