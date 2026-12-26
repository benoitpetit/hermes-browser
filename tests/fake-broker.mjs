// Contract-faithful synthetic SEC-08 CDP broker fixture.
//
// Implements the public broker proof contract from src/cdp-broker-protocol.mjs
// independently of the real CdpBroker, so composition-root clients can be
// proven against the contract even while the broker owner is landing proof
// serving in src/cdp-broker.mjs:
//   - GET /hermes-cdp-broker/proof answers the public family/version body and
//     the x-hermes-cdp-broker header WITHOUT requiring a credential;
//   - every /json/* route requires the per-launch credential header;
//   - WebSocket upgrades require the credential and negotiate the
//     hermes-cdp-v1 subprotocol (configurable to force a mismatch);
//   - every request is recorded (kind, credential presentation, subprotocol)
//     so tests can prove proof-before-credential ordering and fail-closed
//     behavior when the proof is foreign or missing.
//
// This file intentionally does NOT match *.test.mjs, so the unit test runner
// never executes it as a suite.

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  CDP_BROKER_FAMILY,
  CDP_BROKER_HEADER,
  CDP_BROKER_PROOF_PATH,
  CDP_BROKER_PROTOCOL,
  CDP_BROKER_VERSION,
} from '../src/cdp-broker-protocol.mjs';

/**
 * Detect whether the REAL CdpBroker already serves the SEC-08 proof path.
 * Launches the synthetic fd3/fd4 Chrome through the real launcher/broker and
 * asks for the proof. Broker proof serving is owned by the broker owner; tests
 * use this to assert the strong property in both phases (fail-closed today,
 * full success once serving lands) instead of hard-coding either state.
 */
export async function detectRealBrokerProofSupport(iso) {
  const { installFakeChrome } = await import('./fake-chrome.mjs');
  const { launchChrome } = await import('../scripts/chrome-launch.mjs');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const fake = installFakeChrome(iso.root, { name: 'fake-chrome-proof-detect' });
  const launched = await launchChrome({
    chromePath: fake,
    profile: path.join(iso.root, 'proof-detect-profile'),
    extension: path.join(root, 'extension'),
    headless: true,
    timeoutMs: 15000,
    env: iso.env,
  });
  try {
    await launched.waitForDevTools();
    const response = await fetch(`${launched.endpoint}${CDP_BROKER_PROOF_PATH}`);
    return response.ok;
  } finally {
    await launched.stop().catch(() => {});
  }
}

export async function startFakeBroker({
  credential,
  proof = 'valid',          // 'valid' | 'foreign' | 'missing'
  extensionLoaded = true,   // false -> options page resolves to chrome-error://
  pairingForm = true,       // false -> readiness evaluation returns false
  subprotocol = CDP_BROKER_PROTOCOL, // force a wrong negotiated subprotocol
} = {}) {
  const requests = [];
  const targets = new Map();
  let nextTarget = 1;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const presented = req.headers['x-hermes-cdp-broker-credential'] ?? req.headers['x-hermes-cdp-credential'] ?? null;
    if (url.pathname === CDP_BROKER_PROOF_PATH) {
      // The proof is public: it must be answerable WITHOUT any credential so
      // clients can identify the broker before presenting one.
      requests.push({ kind: 'proof', credentialPresented: Boolean(presented || req.headers.authorization) });
      if (proof === 'missing') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const foreign = proof === 'foreign';
      res.writeHead(200, {
        'content-type': 'application/json',
        [CDP_BROKER_HEADER]: foreign ? '2' : CDP_BROKER_VERSION,
      });
      res.end(JSON.stringify(
        foreign
          ? { family: 'native-chrome-devtools', version: CDP_BROKER_VERSION }
          : { family: CDP_BROKER_FAMILY, version: CDP_BROKER_VERSION },
      ));
      return;
    }

    requests.push({ kind: 'http', url: url.pathname, credentialPresented: presented === credential });
    if (presented !== credential) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('unauthorized');
      return;
    }
    if (url.pathname === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        Browser: 'FakeBroker/1.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser`,
      }));
      return;
    }
    if (url.pathname === '/json/new') {
      const raw = url.searchParams.get('url') ?? url.search.slice(1);
      let targetUrl;
      try { targetUrl = decodeURIComponent(raw); } catch { targetUrl = raw; }
      const targetId = `fake-broker-target-${nextTarget++}`;
      const target = {
        id: targetId,
        targetId,
        type: 'page',
        title: '',
        url: extensionLoaded ? targetUrl : 'chrome-error://chromewebdata/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/${targetId}`,
      };
      targets.set(targetId, target);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(target));
      return;
    }
    const closeMatch = /^\/json\/close\/([^/]+)$/.exec(url.pathname);
    if (closeMatch) {
      targets.delete(decodeURIComponent(closeMatch[1]));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: () => subprotocol,
  });
  server.on('upgrade', (req, socket, head) => {
    const presented = req.headers['x-hermes-cdp-credential'] ?? null;
    requests.push({
      kind: 'ws',
      url: req.url ?? '',
      credentialPresented: presented === credential,
      offeredSubprotocol: req.headers['sec-websocket-protocol'] ?? null,
    });
    if (presented !== credential) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        if (message.method === 'Runtime.evaluate') {
          ws.send(JSON.stringify({
            id: message.id,
            result: { result: { type: 'boolean', value: pairingForm } },
          }));
          return;
        }
        ws.send(JSON.stringify({ id: message.id, result: {} }));
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return {
    endpoint,
    requests,
    close: () => new Promise((resolve) => {
      wss.close(() => server.close(() => resolve()));
      server.closeAllConnections?.();
    }),
  };
}
