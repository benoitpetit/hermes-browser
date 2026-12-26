import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import WebSocket from 'ws';
import {
  createCdpBroker,
  cdpAuthHeaders,
  isLoopbackHostname,
  validateCdpCredential,
} from '../src/cdp-broker.mjs';
import { PipeCdpTransport } from '../src/cdp-broker-pipe.mjs';
import { CDP_BROKER_PROTOCOL } from '../src/cdp-broker-protocol.mjs';
import { registerIsolation } from './test-isolation.mjs';

const CREDENTIAL = 'ab'.repeat(32);
const OTHER_CREDENTIAL = 'cd'.repeat(32);

class SyntheticTransport extends EventEmitter {
  sent = [];
  closed = false;
  targets = [{
    targetId: 'stable-target-1',
    type: 'page',
    title: 'Synthetic page',
    url: 'https://example.test/',
    attached: false,
  }];

  send(raw) {
    const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
    this.sent.push(message);
    queueMicrotask(() => {
      if (this.closed) return;
      let result = {};
      if (message.method === 'Browser.getVersion') {
        result = { product: 'SyntheticChrome', protocolVersion: '1.3' };
      } else if (message.method === 'Target.getTargets') {
        result = { targetInfos: this.targets };
      } else if (message.method === 'Target.createTarget') {
        const targetId = 'stable-target-new';
        this.targets.push({ targetId, type: 'page', title: '', url: message.params?.url ?? 'about:blank' });
        result = { targetId };
      } else if (message.method === 'Target.attachToTarget') {
        result = { sessionId: `session-${message.params?.targetId}` };
      } else if (message.method === 'Runtime.evaluate') {
        result = { result: { type: 'number', value: 42 } };
      }
      this.emit('message', JSON.stringify({
        id: message.id,
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
        result,
      }));
    });
  }

  close() {
    this.closed = true;
  }
}

async function makeBroker(t, credential = CREDENTIAL) {
  const transport = new SyntheticTransport();
  const broker = await createCdpBroker({ transport, credential });
  t.after(() => broker.close());
  return { broker, transport };
}

function rawRequest(port, requestPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.once('error', reject);
    request.end();
  });
}

function handshakeStatus(url, options = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, CDP_BROKER_PROTOCOL, options);
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('synthetic WebSocket handshake timed out'));
    }, 2000);
    socket.once('open', () => {
      clearTimeout(timer);
      socket.close();
      resolve(200);
    });
    socket.once('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      resolve(response.statusCode);
    });
    socket.once('error', () => {});
  });
}

async function openSocket(url, credential, origin) {
  const socket = new WebSocket(url, CDP_BROKER_PROTOCOL, {
    headers: {
      ...cdpAuthHeaders(credential),
      ...(origin ? { Origin: origin } : {}),
    },
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('synthetic WebSocket open timed out')), 2000);
    socket.once('open', () => { clearTimeout(timer); resolve(); });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  return socket;
}

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('synthetic CDP response timed out')), 2000);
    socket.once('message', (raw) => {
      clearTimeout(timer);
      resolve(JSON.parse(raw.toString()));
    });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

test('SEC-08 broker authenticates HTTP before any synthetic upstream call', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-broker-http-' });
  const { broker, transport } = await makeBroker(t);
  const url = `${broker.endpoint}/json/version`;

  let response = await fetch(url);
  assert.equal(response.status, 401);
  response = await fetch(url, { headers: cdpAuthHeaders(OTHER_CREDENTIAL) });
  assert.equal(response.status, 401);
  assert.equal(transport.sent.length, 0);

  response = await fetch(url, { headers: cdpAuthHeaders(CREDENTIAL) });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.product, 'SyntheticChrome');
  assert.equal(payload.webSocketDebuggerUrl, `${broker.webSocketEndpoint}/devtools/browser`);
  assert.ok(!JSON.stringify(payload).includes(CREDENTIAL));
  assert.equal(transport.sent.length, 1);
});

test('SEC-08 broker rejects non-local Host and Origin before proxying', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-broker-origin-' });
  const { broker, transport } = await makeBroker(t);
  const auth = cdpAuthHeaders(CREDENTIAL);

  const badHost = await rawRequest(broker.port, '/json/version', {
    headers: { ...auth, Host: 'example.test' },
  });
  assert.equal(badHost.status, 403);
  const badOrigin = await rawRequest(broker.port, '/json/version', {
    headers: { ...auth, Origin: 'https://example.test' },
  });
  assert.equal(badOrigin.status, 403);
  const wrongScheme = await rawRequest(broker.port, '/json/version', {
    headers: { ...auth, Origin: `https://127.0.0.1:${broker.port}` },
  });
  assert.equal(wrongScheme.status, 403);
  assert.equal(transport.sent.length, 0);

  const goodOrigin = await rawRequest(broker.port, '/json/version', {
    headers: { ...auth, Origin: `http://127.0.0.1:${broker.port}` },
  });
  assert.equal(goodOrigin.status, 200);
  assert.equal(transport.sent.length, 1);
});

test('SEC-08 broker authenticates WebSocket upgrades before proxying', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-broker-ws-' });
  const { broker, transport } = await makeBroker(t);
  const url = `${broker.webSocketEndpoint}/devtools/browser`;

  assert.equal(await handshakeStatus(url), 401);
  assert.equal(await handshakeStatus(url, { headers: cdpAuthHeaders(OTHER_CREDENTIAL) }), 401);
  assert.equal(await handshakeStatus(url, {
    headers: { ...cdpAuthHeaders(CREDENTIAL), Origin: 'https://example.test' },
  }), 403);
  assert.equal(transport.sent.length, 0);

  const socket = await openSocket(url, CREDENTIAL);
  assert.equal(socket.protocol, CDP_BROKER_PROTOCOL);
  t.after(() => socket.close());
  const responsePromise = nextMessage(socket);
  socket.send(JSON.stringify({ id: 7, method: 'Browser.getVersion', params: {} }));
  const response = await responsePromise;
  assert.equal(response.id, 7);
  assert.equal(response.result.product, 'SyntheticChrome');
  assert.equal(transport.sent.length, 1);
});

test('SEC-08 broker preserves stable target IDs and attaches page sessions', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-broker-target-' });
  const { broker, transport } = await makeBroker(t);
  const response = await fetch(`${broker.endpoint}/json/list`, { headers: cdpAuthHeaders(CREDENTIAL) });
  assert.equal(response.status, 200);
  const targets = await response.json();
  assert.equal(targets[0].id, 'stable-target-1');
  assert.equal(targets[0].targetId, 'stable-target-1');
  assert.ok(!targets[0].webSocketDebuggerUrl.includes(CREDENTIAL));

  const socket = await openSocket(targets[0].webSocketDebuggerUrl, CREDENTIAL);
  assert.equal(socket.protocol, CDP_BROKER_PROTOCOL);
  t.after(() => socket.close());
  const responsePromise = nextMessage(socket);
  socket.send(JSON.stringify({ id: 9, method: 'Runtime.evaluate', params: { expression: '6 * 7' } }));
  const message = await responsePromise;
  assert.equal(message.id, 9);
  assert.equal(message.result.result.value, 42);
  assert.ok(transport.sent.some((entry) => entry.method === 'Target.attachToTarget'
    && entry.params.targetId === 'stable-target-1'));
  assert.ok(transport.sent.some((entry) => entry.method === 'Runtime.evaluate'
    && entry.sessionId === 'session-stable-target-1'));
});

test('SEC-08 pipe transport uses null-framed CDP and handles split reads', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-pipe-' });
  const readable = new PassThrough();
  const writable = new PassThrough();
  const transport = new PipeCdpTransport({ readable, writable });
  t.after(() => transport.close());
  const received = [];
  transport.on('message', (message) => received.push(message));
  let written = '';
  writable.on('data', (chunk) => { written += chunk.toString(); });

  await transport.send({ id: 1, method: 'Browser.getVersion', params: {} });
  assert.equal(written, '{"id":1,"method":"Browser.getVersion","params":{}}\0');
  readable.write('{"id":1,"result":');
  readable.write('{"product":"Synthetic"}}\0{"id":2,"result":{}}\0');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(received.length, 2);
  assert.equal(received[0].result.product, 'Synthetic');
  assert.equal(received[1].id, 2);
});

test('SEC-08 broker refuses a non-loopback listen address', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-broker-bind-' });
  const transport = new SyntheticTransport();
  await assert.rejects(
    createCdpBroker({ transport, credential: CREDENTIAL, host: '0.0.0.0' }),
    /loopback/i,
  );
  assert.equal(transport.sent.length, 0);
});

test('SEC-08 credential and loopback validators fail closed on ambiguous input', () => {
  assert.equal(validateCdpCredential(CREDENTIAL), CREDENTIAL);
  assert.throws(() => validateCdpCredential('bad credential\n'), /credential/i);
  assert.equal(isLoopbackHostname('[::1]'), true);
  assert.equal(isLoopbackHostname('127.0.0.1'), true);
  assert.equal(isLoopbackHostname('localhost'), true);
  assert.equal(isLoopbackHostname('::ffff:127.0.0.1'), false);
  assert.equal(isLoopbackHostname('2130706433'), false);
  assert.equal(isLoopbackHostname('example.test'), false);
});
