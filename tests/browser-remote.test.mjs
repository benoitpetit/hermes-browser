import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import {
  callBrowserCdp,
  readCdpCredentialFile,
  resolveBrowserRemoteConfig,
} from '../src/browser-remote.mjs';
import {
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
  cdpBrokerProofBody,
} from '../src/cdp-broker-protocol.mjs';
import { cdpAuthHeaders } from '../src/cdp-broker.mjs';
import { registerIsolation } from './test-isolation.mjs';
import { testPosix } from './platform-boundary.mjs';

const CREDENTIAL = 'ef'.repeat(32);

// Synthetic authenticating broker fixture implementing the parent
// src/cdp-broker-protocol.mjs contract: an UNAUTHENTICATED proof route, an
// authenticated /json/version discovery, and a WebSocket route that negotiates
// the CDP_BROKER_PROTOCOL subprotocol. The real createCdpBroker server side is
// being landed by the broker owner; this fixture pins the client-side
// composition assumptions behaviorally.
async function proofBroker(t, options = {}) {
  const {
    credential = CREDENTIAL,
    proof = true,
    proofHeader = true,
    proofBody = null,
    negotiate = true,
    negotiatedProtocol = null,
    socketPath = '/devtools/browser',
    socketHost = null,
    requireAuth = true,
  } = options;
  const seen = { requests: [], wsConnections: 0, wsProtocols: [], credentialHeaders: [] };
  const server = http.createServer((req, res) => {
    seen.requests.push({ url: req.url, authorization: req.headers.authorization ?? null, credential: req.headers['x-hermes-cdp-credential'] ?? null });
    if ((req.url ?? '').split('?')[0] === CDP_BROKER_PROOF_PATH) {
      if (!proof) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      if (proofHeader) res.setHeader(CDP_BROKER_HEADER, CDP_BROKER_VERSION);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(proofBody ?? cdpBrokerProofBody()));
      return;
    }
    if ((req.url ?? '').split('?')[0] === '/json/version') {
      const presented = req.headers['x-hermes-cdp-credential'] ?? null;
      seen.credentialHeaders.push(presented);
      if (requireAuth && presented !== credential) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      const host = socketHost ?? `127.0.0.1:${server.address().port}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${host}${socketPath}` }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  const wss = new WebSocketServer({
    server,
    handleProtocols: (protocols) => {
      if (negotiatedProtocol) return negotiatedProtocol;
      if (!negotiate) return false;
      return protocols.has(CDP_BROKER_PROTOCOL) ? CDP_BROKER_PROTOCOL : false;
    },
  });
  wss.on('connection', (socket, req) => {
    seen.wsConnections += 1;
    seen.wsProtocols.push(socket.protocol);
    seen.credentialHeaders.push(req.headers['x-hermes-cdp-credential'] ?? null);
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      socket.send(JSON.stringify({ id: message.id, result: { product: 'SyntheticProofBroker', echoed: message.method } }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => wss.close(() => server.close(() => resolve()))));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, seen };
}

test('browser-remote accepts endpoint and credential per call through proof + subprotocol', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-call-' });
  const { endpoint, seen } = await proofBroker(t);
  const result = await callBrowserCdp('Browser.getVersion', {}, { endpoint, credential: CREDENTIAL });
  assert.equal(result.product, 'SyntheticProofBroker');
  assert.equal(result.echoed, 'Browser.getVersion');
  // Proof first, WITHOUT any credential; authenticated discovery second.
  assert.equal(seen.requests.length, 2);
  assert.equal(seen.requests[0].url, CDP_BROKER_PROOF_PATH);
  assert.equal(seen.requests[0].credential, null, 'proof request must not carry the credential');
  assert.equal(seen.requests[0].authorization, null, 'proof request must not carry the authorization header');
  assert.equal(seen.requests[1].url, '/json/version');
  assert.equal(seen.requests[1].credential, CREDENTIAL);
  assert.equal(seen.wsConnections, 1);
  assert.deepEqual(seen.wsProtocols, [CDP_BROKER_PROTOCOL], 'the broker must negotiate the required subprotocol');
});

test('browser-remote rejects a native-like endpoint before any credential disclosure or WS connection', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-native-like-' });
  // A native-like CDP server: no proof route, ignores auth, would answer
  // /json/version to anyone. The client must refuse it at the proof gate.
  const { endpoint, seen } = await proofBroker(t, { proof: false, requireAuth: false });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint, credential: CREDENTIAL }),
    (error) => {
      assert.match(error.message, /proof|broker/i);
      assert.ok(!error.message.includes(CREDENTIAL), 'credential must not leak in the error');
      return true;
    },
  );
  assert.deepEqual(seen.credentialHeaders, [], 'no authenticated request may carry the credential');
  assert.ok(seen.requests.every((request) => request.credential === null && request.authorization === null), 'no credential may be disclosed to a native-like endpoint');
  assert.equal(seen.wsConnections, 0, 'no WebSocket connection may be attempted');
});

test('browser-remote rejects wrong proof header or body before credential disclosure', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-proof-shape-' });
  const wrongHeader = await proofBroker(t, { proofHeader: false });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint: wrongHeader.endpoint, credential: CREDENTIAL }),
    /proof|broker/i,
  );
  assert.deepEqual(wrongHeader.seen.credentialHeaders, []);
  assert.equal(wrongHeader.seen.wsConnections, 0);

  const wrongBody = await proofBroker(t, { proofBody: { family: 'native-chrome', version: '1' } });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint: wrongBody.endpoint, credential: CREDENTIAL }),
    /proof|broker/i,
  );
  assert.deepEqual(wrongBody.seen.credentialHeaders, []);
  assert.equal(wrongBody.seen.wsConnections, 0);
});

test('browser-remote fails closed when credential is missing or wrong', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-auth-' });
  const { endpoint, seen } = await proofBroker(t);
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint }),
    /credential/i,
  );
  assert.deepEqual(seen.credentialHeaders, [], 'missing credential fails before any authenticated request');
  const wrong = '00'.repeat(32);
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint, credential: wrong }),
    (error) => {
      assert.match(error.message, /401|unauthorized|credential/i);
      assert.ok(!error.message.includes(wrong));
      assert.ok(!error.message.includes(CREDENTIAL));
      return true;
    },
  );
  // Proof is public; the wrong credential reached only the loopback broker's
  // own discovery route and was never echoed back.
  assert.equal(seen.wsConnections, 0);
});

test('browser-remote rejects non-loopback endpoints before fetching', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-loopback-' });
  let fetches = 0;
  const fetchImpl = async () => { fetches += 1; throw new Error('must not fetch'); };
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, {
      endpoint: 'http://example.test:9222',
      credential: CREDENTIAL,
      fetchImpl,
    }),
    /loopback/i,
  );
  assert.equal(fetches, 0);
});

test('browser-remote rejects a wrong browser socket pathname before connecting', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-socket-path-' });
  const { endpoint, seen } = await proofBroker(t, { socketPath: '/devtools/page/TARGET-B' });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint, credential: CREDENTIAL }),
    /socket|pathname|browser/i,
  );
  assert.equal(seen.wsConnections, 0, 'a browser call must never use a page socket path');
});

test('browser-remote never sends credentials cross-origin via the socket URL', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-cross-origin-' });
  const { endpoint, seen } = await proofBroker(t, { socketHost: '127.0.0.1:1' });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint, credential: CREDENTIAL }),
    /origin|loopback|socket/i,
  );
  assert.equal(seen.wsConnections, 0, 'a socket URL on another origin must never be dialed');
});

test('browser-remote rejects a socket that negotiates the wrong subprotocol', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-subprotocol-' });
  const wrong = await proofBroker(t, { negotiatedProtocol: 'native-chrome-v0' });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint: wrong.endpoint, credential: CREDENTIAL }),
    /subprotocol|protocol/i,
  );

  const none = await proofBroker(t, { negotiate: false });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint: none.endpoint, credential: CREDENTIAL }),
    /subprotocol|protocol|closed|failed/i,
  );
});

testPosix('browser-remote reads only private synthetic credential files with a pre-read bound', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-remote-file-' });
  const { endpoint } = await proofBroker(t);
  const tokenFile = path.join(iso.root, 'synthetic-cdp.token');
  writeFileSync(tokenFile, `${CREDENTIAL}\n`, { mode: 0o600 });
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const result = await callBrowserCdp('Browser.getVersion', {}, { endpoint, tokenFile });
  assert.equal(result.product, 'SyntheticProofBroker');

  chmodSync(tokenFile, 0o644);
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint, tokenFile }),
    /0600|permission|private/i,
  );

  // The size bound is enforced from stat BEFORE the file is read.
  const bigFile = path.join(iso.root, 'big-cdp.token');
  writeFileSync(bigFile, 'a'.repeat(4097), { mode: 0o600 });
  await assert.rejects(readCdpCredentialFile(bigFile), /too large|4096/i);
  const exactFile = path.join(iso.root, 'exact-cdp.token');
  writeFileSync(exactFile, 'b'.repeat(4096), { mode: 0o600 });
  await assert.rejects(readCdpCredentialFile(exactFile), /invalid|credential/i, '4096 bytes of non-credential material is still validated');
});

test('browser-remote fails closed on win32 credential files until ACL evidence exists', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-remote-win32-' });
  const tokenFile = path.join(iso.root, 'win32-cdp.token');
  writeFileSync(tokenFile, `${CREDENTIAL}\n`, { mode: 0o600 });
  await assert.rejects(
    readCdpCredentialFile(tokenFile, { platform: 'win32' }),
    /win32|ACL|not supported/i,
  );
  assert.equal(await readCdpCredentialFile(tokenFile, { platform: 'linux' }), CREDENTIAL);
});

test('browser-remote supports env configuration only when no lazy provider is present', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-remote-env-' });
  const { endpoint } = await proofBroker(t);
  // No provider: sanitized env configuration remains a valid explicit source.
  const result = await callBrowserCdp('Browser.getVersion', {}, {
    env: {
      ...iso.env,
      HERMES_BROWSER_REMOTE_DEBUG_URL: endpoint,
      HERMES_BROWSER_CDP_CREDENTIAL: CREDENTIAL,
    },
  });
  assert.equal(result.product, 'SyntheticProofBroker');
  assert.ok(!endpoint.endsWith(':9222'));
  assert.deepEqual(cdpAuthHeaders(CREDENTIAL).authorization, `Bearer ${CREDENTIAL}`);
});

test('a lazy remoteConfig provider that returns null fails closed without reading ambient env', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-remote-provider-null-' });
  const { endpoint, seen } = await proofBroker(t);
  let providerCalls = 0;
  const remoteConfig = () => { providerCalls += 1; return null; };
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, {
      remoteConfig,
      env: {
        ...iso.env,
        HERMES_BROWSER_REMOTE_DEBUG_URL: endpoint,
        HERMES_BROWSER_CDP_CREDENTIAL: CREDENTIAL,
      },
    }),
    /not active|remote config|launch/i,
  );
  assert.equal(providerCalls, 1, 'the provider is resolved per call');
  assert.equal(seen.requests.length, 0, 'ambient env must not be read when the provider returns null');
});

test('a lazy remoteConfig provider is resolved per call and never cached', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-provider-per-call-' });
  const first = await proofBroker(t);
  const second = await proofBroker(t);
  let current = { endpoint: first.endpoint, credential: CREDENTIAL, tokenFile: null };
  let providerCalls = 0;
  const remoteConfig = () => { providerCalls += 1; return current; };

  const one = await callBrowserCdp('Browser.getVersion', {}, { remoteConfig });
  assert.equal(one.product, 'SyntheticProofBroker');
  assert.equal(first.seen.wsConnections, 1);

  // A browser restart changes the endpoint; the next call must pick it up.
  current = { endpoint: second.endpoint, credential: CREDENTIAL, tokenFile: null };
  const two = await callBrowserCdp('Browser.getVersion', {}, { remoteConfig });
  assert.equal(two.product, 'SyntheticProofBroker');
  assert.equal(second.seen.wsConnections, 1, 'the new endpoint is used without caching the old one');

  // A stopped browser (null) fails the very next call; no stale config is used.
  current = null;
  await assert.rejects(callBrowserCdp('Browser.getVersion', {}, { remoteConfig }), /not active|remote config|launch/i);
  assert.equal(providerCalls, 3, 'every call resolves the provider exactly once');
});

test('provider values take precedence over ambient env; explicit options override a non-null provider', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-provider-precedence-' });
  const provided = await proofBroker(t);
  const explicit = await proofBroker(t);
  const envOnly = { HERMES_BROWSER_REMOTE_DEBUG_URL: 'http://127.0.0.1:1', HERMES_BROWSER_CDP_CREDENTIAL: '00'.repeat(32) };

  const viaProvider = await resolveBrowserRemoteConfig({
    remoteConfig: { endpoint: provided.endpoint, credential: CREDENTIAL, tokenFile: null },
    env: envOnly,
  });
  assert.equal(viaProvider.endpoint, provided.endpoint, 'provider beats env');
  assert.equal(viaProvider.credential, CREDENTIAL);

  const viaExplicit = await resolveBrowserRemoteConfig({
    remoteConfig: () => ({ endpoint: provided.endpoint, credential: CREDENTIAL, tokenFile: null }),
    endpoint: explicit.endpoint,
    credential: CREDENTIAL,
    env: envOnly,
  });
  assert.equal(viaExplicit.endpoint, explicit.endpoint, 'explicit per-call options override a non-null provider');
});

test('browser-remote fails closed with no provider, no env, and no explicit config', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-sec08-remote-no-config-' });
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { env: iso.env }),
    /endpoint|required/i,
  );
});

test('composition: callBrowserCdp composes with the real createCdpBroker (proof + auth + subprotocol + browser socket path)', async (t) => {
  registerIsolation(t, { prefix: 'hermes-sec08-remote-composition-' });
  const { EventEmitter } = await import('node:events');
  const { createCdpBroker } = await import('../src/cdp-broker.mjs');
  // Synthetic upstream CDP transport (the broker owner's fixture pattern).
  class Upstream extends EventEmitter {
    send(raw) {
      const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
      queueMicrotask(() => {
        let result = {};
        if (message.method === 'Browser.getVersion') result = { product: 'SyntheticChrome', protocolVersion: '1.3' };
        else if (message.method === 'Target.getTargets') result = { targetInfos: [] };
        this.emit('message', JSON.stringify({ id: message.id, ...(message.sessionId ? { sessionId: message.sessionId } : {}), result }));
      });
    }
    close() {}
  }
  const broker = await createCdpBroker({ transport: new Upstream(), credential: CREDENTIAL });
  t.after(() => broker.close());
  const result = await callBrowserCdp('Browser.getVersion', {}, { endpoint: broker.endpoint, credential: CREDENTIAL });
  assert.equal(result.product, 'SyntheticChrome', 'the real broker answers through the proof+auth+subprotocol client flow');

  // Wrong credential is rejected by the real broker without leaking it.
  await assert.rejects(
    callBrowserCdp('Browser.getVersion', {}, { endpoint: broker.endpoint, credential: '00'.repeat(32) }),
    (error) => {
      assert.ok(!error.message.includes(CREDENTIAL));
      assert.ok(!error.message.includes('00'.repeat(32)));
      return true;
    },
  );
});
