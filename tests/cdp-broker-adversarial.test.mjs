import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import WebSocket from 'ws';
import {
  createCdpBroker,
  cdpAuthHeaders,
} from '../src/cdp-broker.mjs';
import {
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
  cdpBrokerProofBody,
} from '../src/cdp-broker-protocol.mjs';
import { registerIsolation } from './test-isolation.mjs';

const CREDENTIAL = '01'.repeat(32);
const WRONG_CREDENTIAL = '02'.repeat(32);

class ManualTransport extends EventEmitter {
  sent = [];
  closed = false;
  auto = true;

  send(raw) {
    const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
    this.sent.push(message);
    if (!this.auto) return;
    queueMicrotask(() => {
      if (this.closed) return;
      this.emit('message', {
        id: message.id,
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
        result: { product: 'SyntheticBroker', method: message.method },
      });
    });
  }

  close() { this.closed = true; }
}

async function makeBroker(t, options = {}) {
  const transport = new ManualTransport();
  const broker = await createCdpBroker({
    transport,
    credential: CREDENTIAL,
    requestTimeoutMs: 100,
    ...options,
  });
  t.after(() => broker.close());
  return { broker, transport };
}

function rawRequest(port, requestPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.once('error', reject);
    request.end();
  });
}

function connectWs(url, { credential, protocol, origin, headers = {} } = {}) {
  const options = {
    headers: {
      ...(credential ? cdpAuthHeaders(credential) : {}),
      ...(origin ? { Origin: origin } : {}),
      ...headers,
    },
  };
  const socket = protocol === undefined
    ? new WebSocket(url, options)
    : new WebSocket(url, protocol, options);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('synthetic WebSocket handshake timed out'));
    }, 1500);
    socket.once('open', () => {
      clearTimeout(timer);
      resolve({ status: 200, socket, protocol: socket.protocol });
    });
    socket.once('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      resolve({ status: response.statusCode, socket: null, protocol: null });
    });
    socket.once('error', () => {});
  });
}

function closeWs(result) {
  if (result?.socket) result.socket.terminate();
}

async function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('synthetic CDP message timed out')), 1500);
    socket.once('message', (raw) => {
      clearTimeout(timer);
      resolve(JSON.parse(raw.toString()));
    });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

test('SEC-08 proof is public, exact, non-secret, and does not authenticate normal routes', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-proof-' });
  const { broker, transport } = await makeBroker(t);
  const proofUrl = `${broker.endpoint}${CDP_BROKER_PROOF_PATH}`;

  const response = await fetch(proofUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get(CDP_BROKER_HEADER), CDP_BROKER_VERSION);
  assert.deepEqual(await response.json(), cdpBrokerProofBody());
  assert.equal(JSON.stringify(cdpBrokerProofBody()).includes(CREDENTIAL), false);

  const wrongAuth = await fetch(proofUrl, { headers: cdpAuthHeaders(WRONG_CREDENTIAL) });
  assert.equal(wrongAuth.status, 200, 'proof must not require or validate a credential');
  const normal = await fetch(`${broker.endpoint}/json/version`);
  assert.equal(normal.status, 401);
  const postProof = await rawRequest(broker.port, CDP_BROKER_PROOF_PATH, { method: 'POST' });
  assert.equal(postProof.status, 401, 'only GET proof is public');
  assert.equal(transport.sent.length, 0);
});

test('SEC-08 query-only HTTP credentials are rejected', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-query-http-' });
  const { broker, transport } = await makeBroker(t);
  for (const key of ['token', 'credential', 'access_token']) {
    const response = await fetch(`${broker.endpoint}/json/version?${key}=${CREDENTIAL}`);
    assert.equal(response.status, 401, key);
  }
  assert.equal(transport.sent.length, 0);
});

test('SEC-08 Origin requires the exact effective port including explicit default ports', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-origin-port-' });
  const { broker, transport } = await makeBroker(t);
  const auth = cdpAuthHeaders(CREDENTIAL);

  for (const port of [80, 81]) {
    if (port === broker.port) continue;
    const response = await rawRequest(broker.port, '/json/version', {
      headers: { ...auth, Origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(response.status, 403, `Origin port ${port} must not match broker ${broker.port}`);
  }
  const missingPort = await rawRequest(broker.port, '/json/version', {
    headers: { ...auth, Origin: 'http://127.0.0.1' },
  });
  assert.equal(missingPort.status, 403, 'an Origin without the broker port is not exact');
  assert.equal(transport.sent.length, 0);

  const exact = await rawRequest(broker.port, '/json/version', {
    headers: { ...auth, Origin: `http://127.0.0.1:${broker.port}` },
  });
  assert.equal(exact.status, 200);
  assert.equal(transport.sent.length, 1);
});

test('SEC-08 WebSockets require credential and exact hermes-cdp-v1 negotiation', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-subprotocol-' });
  const { broker, transport } = await makeBroker(t);
  const url = `${broker.webSocketEndpoint}/devtools/browser`;

  const noProtocol = await connectWs(url, { credential: CREDENTIAL });
  assert.notEqual(noProtocol.status, 200);
  closeWs(noProtocol);
  const wrongProtocol = await connectWs(url, { credential: CREDENTIAL, protocol: 'hermes-cdp-v2' });
  assert.notEqual(wrongProtocol.status, 200);
  closeWs(wrongProtocol);
  const queryOnly = await connectWs(`${url}?token=${CREDENTIAL}`, { protocol: CDP_BROKER_PROTOCOL });
  assert.equal(queryOnly.status, 401);
  closeWs(queryOnly);
  assert.equal(transport.sent.length, 0);

  const valid = await connectWs(url, { credential: CREDENTIAL, protocol: CDP_BROKER_PROTOCOL });
  assert.equal(valid.status, 200);
  assert.equal(valid.protocol, CDP_BROKER_PROTOCOL);
  t.after(() => closeWs(valid));
  const responsePromise = nextMessage(valid.socket);
  valid.socket.send(JSON.stringify({ id: 1, method: 'Browser.getVersion', params: {} }));
  const message = await responsePromise;
  assert.equal(message.result.product, 'SyntheticBroker');
  assert.equal(transport.sent.length, 1);
});
