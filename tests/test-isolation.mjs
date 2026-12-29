// Reusable Hermes test-isolation fixtures.
//
// Every Hermes subsystem resolves its home, state, audit, and token locations
// from os.homedir() and HERMES_BROWSER_* environment variables. Left to their
// defaults, a single createBrowserTools(broker) call eagerly creates
// ~/.hermes/hermes-browser/{state,audit}, writes a state key, starts a worker
// thread, and holds the state writer lock. That touches the developer's real
// home and collides with any other process that shares the directory
// (STATE_LOCKED). Spawned servers inherit the same ambient variables.
//
// This helper gives each test a synthetic root plus a sanitized environment so
// no test process ever reads or writes a real Hermes home, token, or browser
// profile. It strips ALL inherited HERMES_BROWSER_* variables before adding
// explicit synthetic values, so a developer's real settings cannot leak in.
//
// Cleanup order is deliberate and registered as a single t.after() hook:
//   1. tracked tools are disposed (releases the state writer lock, stops workers)
//   2. tracked child processes are killed
//   3. the synthetic root is removed LAST
// Disposing before rm means fixture cleanup never strands a lock (no
// STATE_LOCKED) and no asynchronous work touches a deleted directory.
//
// This file intentionally does NOT match *.test.mjs, so the test runner never
// executes it as a suite; it is imported by the owned test files.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ENV_PREFIX = 'HERMES_BROWSER_';

// Fixed, public, synthetic fixture values. These are not secrets.
export const SYNTHETIC_STATE_KEY = '11'.repeat(32); // 32 bytes, hex-encoded (64 chars)
export const SYNTHETIC_TOKEN = '22'.repeat(32); // valid 64-lowercase-hex pairing token
export const SYNTHETIC_EXTENSION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; // 32 chars in [a-p]
export const SYNTHETIC_PORT = 8877;

/** Return a copy of `env` with every HERMES_BROWSER_* variable removed. */
export function stripHermesEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(ENV_PREFIX)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Create a synthetic isolation root and a sanitized environment rooted in it.
 * Returns { root, homeDirectory, stateDir, auditDir, tokenFile, env }.
 * `env` has every inherited HERMES_BROWSER_* stripped, then explicit synthetic
 * HOME / STATE_DIR / STATE_KEY / AUDIT_DIR / TOKEN_FILE / SESSION_ID /
 * EXTENSION_ID / PORT values added. No real home is read or written.
 */
export function createIsolationRoot(prefix = 'hermes-test-isolation-') {
  const logicalRoot = mkdtempSync(path.join(tmpdir(), prefix));
  // macOS exposes /var and /tmp as symlinks into /private/var and /private/tmp.
  // Keeping the logical path here preserves the old synthetic-path guarantees,
  // while exposing realRoot for assertions that inspect files actually created.
  const realRoot = realpathSync(logicalRoot);
  const root = logicalRoot;
  const homeDirectory = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const auditDir = path.join(root, 'audit');
  const tokenFile = path.join(root, 'token', 'bridge-token');
  const tempDir = path.join(root, 'tmp');
  mkdirSync(homeDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });

  const env = {
    ...stripHermesEnv(process.env),
    HOME: homeDirectory,
    USERPROFILE: homeDirectory,
    XDG_CONFIG_HOME: path.join(homeDirectory, '.config'),
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    HERMES_BROWSER_STATE_DIR: stateDir,
    HERMES_BROWSER_STATE_KEY: SYNTHETIC_STATE_KEY,
    HERMES_BROWSER_AUDIT_DIR: auditDir,
    HERMES_BROWSER_TOKEN_FILE: tokenFile,
    HERMES_BROWSER_SESSION_ID: 'hermes-test-isolation',
    HERMES_BROWSER_EXTENSION_ID: SYNTHETIC_EXTENSION_ID,
    HERMES_BROWSER_PORT: String(SYNTHETIC_PORT),
  };

  return { root, realRoot, homeDirectory, stateDir, auditDir, tokenFile, tempDir, env };
}

/** Terminate a child process (SIGTERM, then SIGKILL after a grace period). */
export function killChild(child, graceMs = 250) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, graceMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

/**
 * Register a per-test isolation fixture on the node:test context `t`.
 *
 * Returns an api object:
 *   root, homeDirectory, stateDir, auditDir, tokenFile, env
 *   toolOptions(overrides?)  -> options for createBrowserTools(broker, ...)
 *   spawnEnv(overrides?)     -> env for spawn/spawnSync (undefined/null deletes a key)
 *   trackTools(tools)        -> dispose these tools before the root is removed
 *   trackChild(child)        -> kill this child before the root is removed
 *   cleanup()                -> run the ordered cleanup (also registered on t.after)
 *
 * options.env is merged over the sanitized base environment for this test.
 */
export function registerIsolation(t, { prefix, env: extraEnv = {} } = {}) {
  const iso = createIsolationRoot(prefix);
  const baseEnv = { ...iso.env, ...extraEnv };
  const tools = new Set();
  const children = new Set();
  let cleanedUp = false;

  const api = {
    root: iso.root,
    realRoot: iso.realRoot,
    homeDirectory: iso.homeDirectory,
    stateDir: iso.stateDir,
    auditDir: iso.auditDir,
    tokenFile: iso.tokenFile,
    env: baseEnv,

    toolOptions(overrides = {}) {
      const { env: extra = {}, ...rest } = overrides;
      return {
        homeDirectory: iso.homeDirectory,
        stateDir: iso.stateDir,
        auditDir: iso.auditDir,
        tokenPath: iso.tokenFile,
        tokenConfigured: false,
        extensionId: SYNTHETIC_EXTENSION_ID,
        port: SYNTHETIC_PORT,
        env: { ...baseEnv, ...extra },
        ...rest,
      };
    },

    spawnEnv(overrides = {}) {
      const env = { ...baseEnv };
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined || value === null) delete env[key];
        else env[key] = value;
      }
      return env;
    },

    trackTools(toolsInstance) {
      tools.add(toolsInstance);
      return toolsInstance;
    },

    trackChild(child) {
      children.add(child);
      return child;
    },

    async cleanup() {
      if (cleanedUp) return;
      cleanedUp = true;
      // 1. Dispose tools first so the state writer lock is released and worker
      //    threads stop before any directory is removed (avoids STATE_LOCKED and
      //    async writes into a deleted root).
      for (const toolsInstance of tools) {
        try { await toolsInstance.dispose('test_isolation_cleanup'); } catch { /* best-effort */ }
      }
      tools.clear();
      // 2. Kill child processes before removing their synthetic home.
      for (const child of children) {
        try { await killChild(child); } catch { /* best-effort */ }
      }
      children.clear();
      // 3. Remove the synthetic root LAST.
      rmSync(iso.root, { recursive: true, force: true });
    },
  };

  t.after(() => api.cleanup());
  return api;
}
