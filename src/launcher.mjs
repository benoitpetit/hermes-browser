import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchChrome, pairExtension, resolveChromePath } from '../scripts/chrome-launch.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class BrowserLauncher {
  constructor({
    extensionDir,
    extensionId,
    token,
    chromePath = resolveChromePath(),
    defaultDebugPort = 9222,
  }) {
    this.extensionDir = extensionDir;
    this.extensionId = extensionId;
    this.token = token;
    this.chromePath = chromePath;
    this.defaultDebugPort = defaultDebugPort;
    this.current = null;
  }

  status() {
    if (!this.current) return { running: false };
    return {
      running: true,
      pid: this.current.launched.child.pid,
      profile: this.current.profile,
      debug_port: this.current.debugPort,
      url: this.current.url,
      headless: this.current.headless,
      paired: this.current.paired,
    };
  }

  async start({
    profile,
    headless = true,
    url = 'about:blank',
    debugPort,
    timeoutMs = 20000,
    pair = true,
  } = {}) {
    if (this.current) throw new Error('A launched Chrome instance is already running. Stop it first.');
    if (pair && !this.token) throw new Error('Pairing token is not configured.');
    const port = debugPort ?? this.defaultDebugPort;
    const temp = !profile;
    const profileDir = profile ?? await mkdtemp(path.join(tmpdir(), 'hermes-browser-launch-'));
    let launched;
    try {
      launched = await launchChrome({
        chromePath: this.chromePath,
        profile: profileDir,
        extension: this.extensionDir,
        debugPort: port,
        headless,
        url,
        timeoutMs,
      });
      await launched.waitForDevTools();
      let paired = false;
      if (pair) {
        await pairExtension({
          debugPort: port,
          extensionId: this.extensionId,
          token: this.token,
          timeoutMs: Math.max(timeoutMs, 30000),
        });
        paired = true;
      }
      this.current = { launched, profile: profileDir, temp, debugPort: port, url, headless, paired };
      return this.status();
    } catch (error) {
      if (launched) {
        await launched.stop();
        await this.#waitForExit(launched.child);
      }
      if (temp) await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      throw error;
    }
  }

  async stop() {
    if (!this.current) return { running: false, stopped: false };
    const current = this.current;
    this.current = null;
    await current.launched.stop();
    await this.#waitForExit(current.launched.child);
    if (current.temp) {
      await rm(current.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
    return { running: false, stopped: true };
  }

  async #waitForExit(child, timeoutMs = 5000) {
    if (child.exitCode !== null) return;
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      sleep(timeoutMs),
    ]);
  }
}
