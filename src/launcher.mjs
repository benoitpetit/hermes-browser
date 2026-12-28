import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchChrome, pairExtension, resolveChromePath } from '../scripts/chrome-launch.mjs';
import { registerActiveTempDir, unregisterActiveTempDir } from './cleanup.mjs';

export const DEFAULT_LAUNCH_TERM_GRACE_MS = 1000;
export const DEFAULT_LAUNCH_EXIT_TIMEOUT_MS = 5000;

function hasExited(child) {
  if (!child) return true;
  return (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined);
}

function isFullyCleaned(current) {
  return current?.cleaned === true && current?.profileCleaned === true;
}

function abortReason(signal, fallback = 'Browser launch was aborted.') {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(fallback);
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortReason(signal);
}

function raceWithSignal(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(reject, abortReason(signal));
    const finish = (callback, value) => {
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

export class BrowserLauncher {
  constructor({
    extensionDir,
    extensionId,
    token,
    tokenProvider = null,
    chromePath = resolveChromePath(),
    // Deprecated input is accepted so old server construction fails at the
    // explicit start call, never by opening a fixed native listener.
    defaultDebugPort = null,
    env = process.env,
    platform = process.platform,
    mkdtempImpl = mkdtemp,
    mkdirImpl = mkdir,
    chmodImpl = chmod,
    launchImpl = launchChrome,
    pairImpl = pairExtension,
    onSpawn = null,
    onUnexpectedExit = null,
    killImpl = null,
    termGraceMs = DEFAULT_LAUNCH_TERM_GRACE_MS,
    exitTimeoutMs = DEFAULT_LAUNCH_EXIT_TIMEOUT_MS,
    // Optional overall bound for the public start() promise. 0 disables it.
    // Production entry points configure a bound; a timed-out start cancels the
    // request and leaves marked state for late-handle cleanup instead of
    // deleting a profile a non-cooperative launch could still use.
    startTimeoutMs = 0,
    tempRoot = tmpdir(),
    registerTempDirImpl = registerActiveTempDir,
    unregisterTempDirImpl = unregisterActiveTempDir,
    rmImpl = rm,
  } = {}) {
    if (!Number.isInteger(termGraceMs) || termGraceMs < 0) {
      throw new Error('termGraceMs must be a non-negative integer.');
    }
    if (!Number.isInteger(exitTimeoutMs) || exitTimeoutMs <= 0) {
      throw new Error('exitTimeoutMs must be a positive integer.');
    }
    if (!Number.isInteger(startTimeoutMs) || startTimeoutMs < 0) {
      throw new Error('startTimeoutMs must be a non-negative integer.');
    }
    this.extensionDir = extensionDir;
    this.extensionId = extensionId;
    this.token = token;
    this.tokenProvider = tokenProvider;
    this.chromePath = chromePath;
    this.defaultDebugPort = defaultDebugPort;
    this.env = env;
    this.platform = platform;
    this.mkdtempImpl = mkdtempImpl;
    this.mkdirImpl = mkdirImpl;
    this.chmodImpl = chmodImpl;
    this.launchImpl = launchImpl;
    this.pairImpl = pairImpl;
    this.onSpawn = onSpawn;
    this.onUnexpectedExit = onUnexpectedExit;
    this.killImpl = killImpl;
    this.termGraceMs = termGraceMs;
    this.exitTimeoutMs = exitTimeoutMs;
    this.startTimeoutMs = startTimeoutMs;
    this.tempRoot = tempRoot;
    this.registerTempDirImpl = registerTempDirImpl;
    this.unregisterTempDirImpl = unregisterTempDirImpl;
    this.rmImpl = rmImpl;
    this.current = null;
    this.cleanupFailure = null;
    this.cleanupFailurePromise = null;
    this.cleanupFailurePromiseOwner = null;
    this.operationQueue = Promise.resolve();
    this.startRequests = new Set();
    this.activeStart = null;
    this.generation = 0;
  }

  status() {
    const current = this.current ?? this.cleanupFailure;
    if (!current) return { running: false };
    const launched = this.current?.launched;
    return {
      running: true,
      pid: launched?.child?.pid ?? null,
      profile: current.profile,
      debug_port: launched?.debugPort ?? launched?.port ?? null,
      endpoint: launched?.endpoint ?? null,
      url: launched?.child && !hasExited(launched.child) ? current.url : null,
      headless: current.headless,
      paired: this.current?.paired ?? false,
      transport: launched?.transport ?? 'remote-debugging-pipe',
    };
  }

  /**
   * Internal shutdown state, separate from the public browser_launch status.
   * A pending start is not the idle "nothing to stop" case even before a child
   * or PID exists. No paths, endpoints, PIDs, or credentials are exposed here.
   */
  getShutdownState() {
    return {
      running: this.current !== null || this.cleanupFailure !== null,
      startPending: [...this.startRequests].some((request) => !request.settled),
    };
  }

  /**
   * Internal parent-integration hook. This is intentionally separate from
   * status(), which is returned by browser_launch and must not reveal secrets.
   */
  getRemoteConfig() {
    if (!this.current || !this.current.launched.child || hasExited(this.current.launched.child)) return null;
    const { launched } = this.current;
    return {
      endpoint: launched.endpoint,
      credential: launched.credential,
      tokenFile: launched.tokenFile ?? null,
    };
  }

  getBrowserRemoteOptions() {
    return this.getRemoteConfig();
  }

  start(options = {}) {
    if ([...this.startRequests].some((request) => request.cancelRequested && !request.settled)) {
      return Promise.reject(new Error('A previous launch is still cleaning up after cancellation.'));
    }
    const controller = new AbortController();
    const request = {
      controller,
      options,
      generation: this.generation,
      cancelRequested: false,
      settled: false,
      finalizing: false,
      current: null,
      profileDir: null,
      temp: false,
      operation: null,
      callerSignal: options.signal ?? null,
      onCallerAbort: null,
    };
    this.startRequests.add(request);
    const onCallerAbort = () => this.#cancelRequest(request, abortReason(request.callerSignal));
    request.onCallerAbort = onCallerAbort;
    if (request.callerSignal) {
      if (request.callerSignal.aborted) onCallerAbort();
      else request.callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const operation = this.operationQueue.then(() => this.#startRequest(request));
    request.operation = operation;
    this.operationQueue = operation.catch(() => {});
    operation.then(
      () => this.#finishRequest(request),
      () => this.#finishRequest(request),
    );
    let startTimer = null;
    if (this.startTimeoutMs > 0) {
      startTimer = setTimeout(() => {
        if (request.settled) return;
        const error = new Error('Browser launch did not settle within the configured start timeout; cancellation was requested and marked profile state is retained until it settles.');
        error.name = 'TimeoutError';
        error.code = 'LAUNCH_TIMEOUT';
        this.#cancelRequest(request, error);
      }, this.startTimeoutMs);
    }
    return raceWithSignal(operation, controller.signal).finally(() => {
      if (startTimer) clearTimeout(startTimer);
      request.callerSignal?.removeEventListener('abort', onCallerAbort);
    });
  }

  #finishRequest(request) {
    request.settled = true;
    this.startRequests.delete(request);
    if (this.activeStart === request) this.activeStart = null;
    const current = this.current;
    if (current?.request === request && current.cleaned && !current.profileCleaned) {
      // Close the small settlement window where resource cleanup finished
      // while the request was still pending and profile finalization deferred.
      void this.#cleanupCurrent(current).catch(() => {});
    }
  }

  #cancelRequest(request, reason) {
    if (request.settled) return;
    request.cancelRequested = true;
    if (!request.controller.signal.aborted) request.controller.abort(reason);
    if (request.current && !isFullyCleaned(request.current)) {
      void this.#stopCurrent(request.current).catch(() => {});
    }
  }

  #abortCurrentStart(current, error) {
    const request = current.request;
    if (!request || request.settled || request.controller.signal.aborted) return;
    request.cancelRequested = true;
    request.controller.abort(error);
  }

  async #startRequest(request) {
    const { signal } = request.controller;
    this.activeStart = request;
    throwIfAborted(signal);
    if (request.generation !== this.generation) throw abortReason(signal);
    if (this.current?.profileCleanupPending) throw new Error('Previous browser profile cleanup is still in progress.');
    if (this.current) throw new Error('A launched Chrome instance is already running. Stop it first.');
    if (this.cleanupFailure) throw new Error('Previous browser launch cleanup is incomplete; stop before starting again.');

    const {
      profile,
      headless = true,
      url = 'about:blank',
      debugPort,
      timeoutMs = 20000,
      pair = true,
      onSpawn: startOnSpawn = null,
    } = request.options;
    if ((debugPort !== null && debugPort !== undefined)
      || (this.defaultDebugPort !== null && this.defaultDebugPort !== undefined)) {
      throw new Error('Fixed debugPort is disabled; browser launch uses an ephemeral authenticated broker.');
    }
    // A server may defer credential creation until after state/audit readiness.
    // Resolve the additive provider only for a paired launch; construction and
    // pair:false launches must not read or create credentials as a side effect.
    const pairingToken = this.token ?? (pair && typeof this.tokenProvider === 'function' ? this.tokenProvider() : null);
    if (pair && !pairingToken) throw new Error('Pairing token is not configured.');
    if (this.platform === 'win32') {
      // Keep the ratified live-transport refusal ahead of every profile and
      // active-marker side effect, not merely ahead of the eventual spawn.
      throw new Error('BrowserLauncher live Chrome is not supported on win32; refusing before profile creation or launch.');
    }

    const temp = !profile;
    request.temp = temp;
    let profileDir;
    let current = null;
    try {
      profileDir = profile ?? await this.mkdtempImpl(path.join(this.tempRoot, 'hermes-browser-launch-'));
      request.profileDir = profileDir;
      throwIfAborted(signal);
      // Explicit profiles may not exist yet. Registration requires a real
      // directory, and must precede every launch/spawn path.
      if (profile) {
        const created = await this.mkdirImpl(profileDir, { recursive: true, mode: 0o700 });
        if (created !== undefined) await this.chmodImpl(profileDir, 0o700);
      }
      throwIfAborted(signal);
      await this.registerTempDirImpl(profileDir, { purpose: 'browser-profile' });
      throwIfAborted(signal);

      const onSpawn = (child, context = {}) => {
        // Register internally before calling external supervision hooks. This
        // makes the PID visible even while broker/readiness work is pending.
        // Every callback generation goes through the same collective adoption
        // as final handles; a repeated onSpawn must never replace its owner.
        const facade = {
          child,
          stop: context.stop,
          terminate: context.terminate,
          endpoint: context.endpoint,
          credential: context.credential,
          tokenFile: context.tokenFile ?? null,
          transport: 'remote-debugging-pipe',
        };
        const adopted = this.#adoptLaunched(request, current, facade, profileDir, temp, url, headless);
        // Adoption publishes request.current before any marker-restoration
        // await. Capture it now, not in a later microtask, so concurrent first
        // callbacks share one owner and synchronous hooks see their own PID.
        current = request.current;
        const runHooks = () => {
          throwIfAborted(signal);
          const spawnContext = {
            ...context,
            detached: false,
            signal,
            profile: profileDir,
            tokenFile: context.tokenFile ?? null,
          };
          const callbacks = [];
          if (typeof this.onSpawn === 'function') callbacks.push(this.onSpawn(child, spawnContext));
          if (typeof startOnSpawn === 'function' && startOnSpawn !== this.onSpawn) {
            callbacks.push(startOnSpawn(child, spawnContext));
          }
          if (callbacks.some((value) => value && typeof value.then === 'function')) {
            return Promise.all(callbacks).then(() => throwIfAborted(signal));
          }
          throwIfAborted(signal);
          return undefined;
        };
        if (adopted && typeof adopted.then === 'function') {
          return Promise.resolve(adopted).then(runHooks);
        }
        return runHooks();
      };

      // BrowserLauncher/server-owned Chrome stays in the server's process
      // group. Standalone users of launchChrome retain that function's default.
      const launched = await this.launchImpl({
        chromePath: this.chromePath,
        profile: profileDir,
        extension: this.extensionDir,
        headless,
        url,
        timeoutMs,
        env: this.env,
        platform: this.platform,
        detached: false,
        signal,
        onSpawn,
      });
      // Adopt every returned handle before honoring abort. A final handle is a
      // new resource generation even when facade cleanup is still in flight.
      current = await this.#adoptLaunched(request, current, launched, profileDir, temp, url, headless);
      throwIfAborted(signal);

      await raceWithSignal(
        Promise.resolve().then(() => launched.waitForDevTools({ signal })),
        signal,
      );
      throwIfAborted(signal);
      if (pair) {
        await raceWithSignal(Promise.resolve().then(() => this.pairImpl({
          endpoint: launched.endpoint,
          credential: launched.credential,
          launched,
          extensionId: this.extensionId,
          token: pairingToken,
          timeoutMs: Math.max(timeoutMs, 30000),
          signal,
        })), signal);
        current.paired = true;
      }
      throwIfAborted(signal);
      if (hasExited(launched.child)) throw new Error('Chrome exited during launch.');
      return this.status();
    } catch (error) {
      // Once launchImpl has settled, its final error handle is available. Mark
      // that boundary before cleanup so profile removal cannot race a handle
      // which may still arrive from a pending launch.
      request.finalizing = true;
      // launchChrome attaches a non-enumerable internal handle when it fails.
      // Adopt every new resource generation before any cleanup decision, even
      // when the local onSpawn facade was already cleaned.
      if (profileDir && error?.launched && current?.launched !== error.launched) {
        current = await this.#adoptLaunched(request, current, error.launched, profileDir, temp, url, headless);
      }
      if (current) {
        // Error finalization may adopt another handle for a child whose stop
        // already failed. Do not automatically replay that failed termination;
        // an explicit later stop remains retryable.
        if (!isFullyCleaned(current)) await this.#stopCurrent(current, { retryFailed: false });
      } else if (profileDir) {
        // No spawn hook ran, so there is no child to kill. Once launchImpl has
        // settled, broker/start state cannot appear later behind this cleanup.
        if (!await this.#cleanupProfile(profileDir, temp)) {
          // Preserve a bounded, secret-free retry state after the request leaves.
          this.cleanupFailure = { profile: profileDir, temp, headless };
          throw new Error('Browser launch cleanup was incomplete; temporary state may remain.');
        }
      }
      throw error;
    }
  }

  async stop() {
    // Stop is deliberately not queued behind start(). Abort every queued or
    // active request, then supervise current, late, and detached-cleanup state.
    // One deadline bounds the composite wait; no success return bypasses it.
    const deadline = Date.now() + this.exitTimeoutMs;
    this.generation += 1;
    const requests = [...this.startRequests];
    for (const request of requests) {
      request.cancelRequested = true;
      if (!request.controller.signal.aborted) request.controller.abort();
    }

    let stopResult = null;
    let profileDeferred = false;
    const current = this.current;
    if (current) {
      const initialWait = await this.#within(
        this.#stopCurrent(current),
        Math.max(0, deadline - Date.now()),
      );
      if (!initialWait.completed || initialWait.error) return { running: true, stopped: false };
      stopResult = initialWait.value;
      profileDeferred = this.#isProfileDeferred(current);
      // A resource-clean/profile-deferred result must wait for the request's
      // final handle boundary. Every other failure remains an honest early return.
      if (!profileDeferred && (stopResult.running === true || stopResult.stopped !== true)) {
        return stopResult;
      }
    }

    const pending = requests.filter((request) => !request.settled);
    if (pending.length > 0) {
      const allSettled = Promise.all(pending.map((request) => request.operation?.catch(() => {}) ?? Promise.resolve()));
      const pendingWait = await this.#within(allSettled, Math.max(0, deadline - Date.now()));
      if (!pendingWait.completed) {
        const lateCurrent = this.current;
        if (lateCurrent?.lastStopResult
          && (lateCurrent.lastStopResult.running === true || lateCurrent.lastStopResult.stopped !== true)) {
          return lateCurrent.lastStopResult;
        }
        return { running: lateCurrent ? true : false, stopped: false };
      }
    }

    // Propagate a late handle's actual result, but continue through the final
    // detached-cleanup check before allowing any successful return. If the
    // first pass deferred profile removal, retry now that the request settled.
    const lateCurrent = this.current;
    if (lateCurrent) {
      let lateResult = lateCurrent.lastStopResult;
      if (profileDeferred || !lateResult || (lateResult.stopped === true && !isFullyCleaned(lateCurrent))) {
        const lateWait = await this.#within(
          this.#stopCurrent(lateCurrent),
          Math.max(0, deadline - Date.now()),
        );
        if (!lateWait.completed || lateWait.error) return { running: true, stopped: false };
        lateResult = lateWait.value;
      }
      if (lateResult.running === true || lateResult.stopped !== true) return lateResult;
      stopResult = lateResult;
    }
    if (this.current) return { running: true, stopped: false };
    if (requests.some((request) => !request.settled)) return { running: false, stopped: false };

    const failure = this.cleanupFailure;
    if (failure) {
      const cleaned = await this.#within(
        this.#cleanupDetachedFailure(failure),
        Math.max(0, deadline - Date.now()),
      );
      if (!cleaned.completed || cleaned.error || cleaned.value !== true) {
        return { running: false, stopped: false };
      }
      if (this.cleanupFailure === failure) this.cleanupFailure = null;
      stopResult ??= { running: false, stopped: true };
    }
    // New starts may be admitted while an older stop waits. Every successful
    // return must re-read live state, not only the captured request list.
    const startPending = [...this.startRequests].some((request) => !request.settled);
    if (this.current || this.cleanupFailure || startPending) {
      return { running: true, stopped: false };
    }
    if (profileDeferred) return { running: false, stopped: true };
    return stopResult ?? { running: false, stopped: requests.length > 0 };
  }

  async #stopCurrent(current, { retryFailed = true } = {}) {
    current.stopRequested = true;
    if (isFullyCleaned(current)) return { running: false, stopped: true };
    if (current.stopPromise) return current.stopPromise;
    const stopGeneration = current.stopGeneration + 1;
    current.stopGeneration = stopGeneration;
    // Publish stopPromise before any synthetic kill/transport callback can
    // re-enter. One deadline bounds every resource generation and profile
    // finalization; a deferred profile is not a successful stop.
    const promise = Promise.resolve().then(async () => {
      current.stopping = true;
      const deadline = Date.now() + this.exitTimeoutMs;
      let clean = true;
      for (let index = 0; index < current.resources.length; index += 1) {
        const resource = current.resources[index];
        if (resource.cleaned) continue;
        const stopped = await this.#within(
          this.#stopResource(current, resource, deadline, retryFailed, stopGeneration),
          Math.max(0, deadline - Date.now()),
        );
        if (!stopped.completed || stopped.error || stopped.value?.stopped !== true) clean = false;
        if (!stopped.completed) break;
      }
      this.#refreshCleaned(current);
      if (current.cleaned) {
        const cleanup = await this.#within(
          this.#cleanupCurrent(current),
          Math.max(0, deadline - Date.now()),
        );
        if (!cleanup.completed || cleanup.error || cleanup.value !== true) clean = false;
      } else {
        clean = false;
      }
      current.stopping = false;
      const running = current.resources.some((resource) => (
        !resource.cleaned && !hasExited(resource.launched.child)
      ));
      return { running, stopped: clean && !running && isFullyCleaned(current) };
    });
    current.lastStopResult = null;
    current.stopPromise = promise;
    try {
      const result = await promise;
      current.lastStopResult = result;
      return result;
    } finally {
      if (current.stopPromise === promise && !isFullyCleaned(current)) current.stopPromise = null;
    }
  }

  async #stopResource(current, resource, deadline, retryFailed = true, stopGeneration) {
    if (resource.cleaned) return { running: false, stopped: true };
    if (resource.stopPromise) return resource.stopPromise;
    const child = resource.launched.child;
    const sharedLiveFailure = !hasExited(child) && resource.childState.lastStopResult?.running === true;
    if (sharedLiveFailure && (!retryFailed || resource.childState.stopGeneration === stopGeneration)) {
      // One termination sequence per child per stop generation. Automatic
      // finalization also preserves earlier failures; a later explicit stop
      // receives a new generation and remains retryable.
      return { running: true, stopped: false };
    }
    const promise = Promise.resolve().then(async () => {
      resource.stopping = true;
      const { launched } = resource;
      const canSignal = typeof this.killImpl === 'function'
        || typeof launched.terminate === 'function'
        || typeof child?.kill === 'function';
      if (!canSignal && typeof launched.stop === 'function') {
        // Legacy synthetic handles without kill()/terminate() use stop() as
        // their termination fallback. Real ChildProcess handles never take
        // this path, so live broker/token state is not released early.
        const resourceStop = Promise.resolve().then(() => launched.stop());
        resource.resourceStopPromise = resourceStop;
        resourceStop.catch(() => {});
      }
      this.#signalChild(resource, 'SIGTERM');

      const termBudget = Math.min(this.termGraceMs, Math.max(0, deadline - Date.now()));
      let exited = await this.#waitForExit(child, termBudget);
      if (!exited && Date.now() < deadline) {
        resource.escalated = true;
        this.#signalChild(resource, 'SIGKILL');
        exited = await this.#waitForExit(child, Math.max(0, deadline - Date.now()));
      }
      if (!exited && !hasExited(child)) {
        resource.stopping = false;
        return { running: true, stopped: false };
      }

      const cleanup = await this.#within(
        this.#cleanupResource(current, resource),
        Math.max(0, deadline - Date.now()),
      );
      resource.stopping = false;
      if (!cleanup.completed || cleanup.error || cleanup.value !== true) {
        return { running: !hasExited(child), stopped: false };
      }
      return { running: false, stopped: true };
    });
    resource.lastStopResult = null;
    resource.stopPromise = promise;
    try {
      const result = await promise;
      resource.lastStopResult = result;
      resource.childState.lastStopResult = result;
      resource.childState.stopGeneration = stopGeneration;
      return result;
    } finally {
      if (resource.stopPromise === promise && !resource.cleaned) resource.stopPromise = null;
    }
  }

  #signalChild(resource, signal) {
    const { launched } = resource;
    const child = launched.child;
    if (!child || hasExited(child)) return;
    try {
      if (typeof this.killImpl === 'function') {
        this.killImpl(child.pid, signal, child);
      } else if (typeof launched.terminate === 'function') {
        if (launched.terminate(signal) === false) {
          resource.signalError = new Error(`Chrome could not be signalled with ${signal}.`);
        }
      } else if (typeof child.kill === 'function') {
        child.kill(signal);
      }
      // Synthetic children without kill() are terminated by their injected
      // launched.stop(); never guess and signal a real OS PID from a fixture.
    } catch (error) {
      resource.signalError = error;
    }
  }

  #adoptLaunched(request, previous, launched, profileDir, temp, url, headless) {
    // request.current is published synchronously by every adoption. Resolve it
    // before creating anything so concurrent first onSpawn callbacks cannot
    // both observe null and replace one another's owner.
    previous ??= request.current ?? (this.current?.request === request ? this.current : null);
    if (previous?.launched === launched) {
      this.#watchLaunch(previous, previous.resources[previous.resources.length - 1]);
      return previous;
    }
    if (!previous) {
      // Registration already happened before launchImpl. Do not duplicate it
      // for a late pre-spawn handle.
      const current = this.#createCurrent(launched, profileDir, temp, url, headless, request);
      request.current = current;
      this.current = current;
      this.#watchLaunch(current, current.resources[0]);
      return current;
    }

    // A final handle is another resource generation, never a reason to retire
    // the facade. Keep one profile owner and collect every distinct handle so
    // an in-flight or later stop cannot orphan an older child/broker/credential.
    // Handles representing the same child also share its termination result.
    const existingChildResource = launched.child
      ? previous.resources.find((entry) => entry.launched.child === launched.child)
      : null;
    const resource = this.#createResource(launched, existingChildResource?.childState);
    const restoreMarker = previous.profileCleaned || !previous.markerActive;
    previous.resources.push(resource);
    previous.launched = launched;
    previous.cleaned = false;
    previous.profileCleaned = false;
    previous.profileCleanupPending = true;
    previous.resourceGeneration += 1;
    previous.lastStopResult = null;
    request.current = previous;
    if (!this.current) this.current = previous;
    this.#watchLaunch(previous, resource);
    if (restoreMarker) return this.#restoreProfileMarker(previous).then(() => previous);
    return previous;
  }

  #createResource(launched, childState = null) {
    return {
      launched,
      childState: childState ?? { lastStopResult: null, stopGeneration: null },
      cleaned: false,
      stopping: false,
      escalated: false,
      stopPromise: null,
      lastStopResult: null,
      cleanupPromise: null,
      resourceStopPromise: null,
      listeners: [],
      signalError: null,
    };
  }

  #createCurrent(launched, profileDir, temp, url, headless, request = null) {
    return {
      launched,
      resources: [this.#createResource(launched)],
      resourceGeneration: 0,
      profile: profileDir,
      temp,
      url,
      headless,
      paired: false,
      cleaned: false,
      profileCleaned: false,
      profileCleanupPending: false,
      markerActive: true,
      markerError: null,
      stopping: false,
      stopPromise: null,
      stopGeneration: 0,
      lastStopResult: null,
      cleanupPromise: null,
      request,
      stopRequested: false,
      unexpectedExitNotified: false,
    };
  }

  #refreshCleaned(current) {
    current.cleaned = current.resources.length > 0
      && current.resources.every((resource) => resource.cleaned);
    return current.cleaned;
  }

  #canFinalizeProfile(request) {
    return !request || request.settled || request.finalizing;
  }

  #isProfileDeferred(current) {
    return current?.cleaned === true
      && current.profileCleaned !== true
      && !this.#canFinalizeProfile(current.request);
  }

  async #restoreProfileMarker(current) {
    try {
      const created = await this.mkdirImpl(current.profile, { recursive: true, mode: 0o700 });
      if (created !== undefined) await this.chmodImpl(current.profile, 0o700);
      await this.registerTempDirImpl(current.profile, { purpose: 'browser-profile' });
      current.markerActive = true;
      current.markerError = null;
      current.profileCleaned = false;
      return true;
    } catch (error) {
      current.markerActive = false;
      current.markerError = error;
      return false;
    }
  }

  #watchLaunch(current, resource) {
    const { launched } = resource;
    const child = launched.child;
    const transport = launched.broker?.transport;
    const claimUnexpected = () => {
      // Only a settled launch is "after readiness"; a pending start reports
      // through its start rejection instead. stop()-initiated exits are
      // expected and must never notify. Claim before initiating cleanup so a
      // stop triggered by the same loss cannot mask the unexpected event.
      if (current.request?.settled !== true) return false;
      if (current.stopRequested || current.unexpectedExitNotified) return false;
      current.unexpectedExitNotified = true;
      return true;
    };
    const handleLoss = (reason, cleanup) => {
      const unexpected = claimUnexpected();
      const done = Promise.resolve().then(cleanup).catch(() => {});
      if (!unexpected) {
        void done;
        return;
      }
      void done.finally(() => {
        try {
          this.onUnexpectedExit?.({ reason });
        } catch {
          // An observer failure must not break launcher cleanup.
        }
      });
    };
    const onExit = () => {
      if (resource.cleaned) return;
      this.#abortCurrentStart(current, new Error('Chrome exited during launch.'));
      handleLoss('chrome-exited', () => this.#cleanupCurrent(current));
    };
    const onTransportClose = () => {
      if (resource.cleaned) return;
      this.#abortCurrentStart(current, new Error('Chrome transport closed during launch.'));
      if (!hasExited(child)) handleLoss('transport-closed', () => this.#stopCurrent(current));
      else handleLoss('chrome-exited', () => this.#cleanupCurrent(current));
    };
    if (child && typeof child.once === 'function'
      && !resource.listeners.some((entry) => entry.emitter === child && entry.event === 'exit')) {
      child.once('exit', onExit);
      resource.listeners.push({ emitter: child, event: 'exit', listener: onExit });
    }
    if (transport && typeof transport.once === 'function'
      && !resource.listeners.some((entry) => entry.emitter === transport && entry.event === 'close')) {
      transport.once('close', onTransportClose);
      resource.listeners.push({ emitter: transport, event: 'close', listener: onTransportClose });
    }
    if (hasExited(child)) queueMicrotask(onExit);
  }

  #unwatchLaunch(resource) {
    for (const { emitter, event, listener } of resource.listeners.splice(0)) {
      if (typeof emitter.off === 'function') emitter.off(event, listener);
      else emitter.removeListener?.(event, listener);
    }
  }

  async #cleanupGenerationConflict(current) {
    const next = this.current;
    if (next && !isFullyCleaned(next) && (!next.markerActive || next.profileCleaned)) {
      // Defense in depth after a generation conflict. The primary protection is
      // the request/finalization barrier below, which prevents old recursive
      // removal from starting while a final handle can still arrive.
      await this.#restoreProfileMarker(next);
    }
    current.stopping = false;
    return false;
  }

  async #cleanupResource(current, resource) {
    if (resource.cleaned) return true;
    if (resource.cleanupPromise) return resource.cleanupPromise;
    // Never release live state merely because stop() was called or timed out.
    if (!hasExited(resource.launched.child)) return false;
    const promise = Promise.resolve().then(async () => {
      resource.stopping = true;
      this.#unwatchLaunch(resource);
      const { launched } = resource;
      let clean = true;
      let usedResourceStop = false;
      try {
        if (typeof launched.cleanup === 'function') await launched.cleanup();
        else if (resource.resourceStopPromise) {
          usedResourceStop = true;
          await resource.resourceStopPromise;
        } else if (typeof launched.stop === 'function') {
          await launched.stop({ signalChild: false });
        } else if (launched.broker || launched.tokenFile) {
          clean = false;
        }
      } catch {
        clean = false;
      }
      if (!clean) {
        // A rejected legacy stop is retryable; do not memoize its failure as a
        // permanent resource-free success on the next stop.
        if (usedResourceStop) resource.resourceStopPromise = null;
        resource.stopping = false;
        return false;
      }
      resource.cleaned = true;
      resource.stopping = false;
      this.#refreshCleaned(current);
      return true;
    });
    resource.cleanupPromise = promise;
    try {
      const clean = await promise;
      if (!clean && resource.cleanupPromise === promise) resource.cleanupPromise = null;
      return clean;
    } catch {
      if (resource.cleanupPromise === promise) resource.cleanupPromise = null;
      resource.stopping = false;
      return false;
    }
  }

  async #cleanupCurrent(current) {
    if (isFullyCleaned(current)) return true;
    if (current.cleanupPromise) return current.cleanupPromise;
    const promise = Promise.resolve().then(async () => {
      current.stopping = true;
      // Iterate the live array: a handle adopted during any await is appended
      // and must be cleaned by this same pass rather than retired as a facade.
      for (let index = 0; index < current.resources.length; index += 1) {
        const resource = current.resources[index];
        if (!resource.cleaned) await this.#cleanupResource(current, resource);
      }
      this.#refreshCleaned(current);
      // Resource failure preserves the profile, active marker, and remaining
      // evidence for a later retry. Profile deletion is never attempted here.
      if (!current.cleaned) {
        current.stopping = false;
        return false;
      }
      if (this.current !== current) return this.#cleanupGenerationConflict(current);
      if (!this.#canFinalizeProfile(current.request)) {
        // Prevention, not marker restoration: while launchImpl can still settle
        // with a final handle, neither unregister nor recursive rm may start.
        current.profileCleanupPending = true;
        current.stopping = false;
        return false;
      }

      const generation = current.resourceGeneration;
      current.profileCleanupPending = true;
      if (!current.markerActive && !await this.#restoreProfileMarker(current)) {
        current.stopping = false;
        return false;
      }
      let clean = true;
      // Active-marker removal always precedes recursive temp-profile removal.
      if (await this.#unregisterProfile(current.profile)) current.markerActive = false;
      else clean = false;
      if (generation !== current.resourceGeneration || !current.cleaned || this.current !== current) {
        return this.#cleanupGenerationConflict(current);
      }
      if (current.temp && !await this.#removeProfile(current.profile)) clean = false;
      if (generation !== current.resourceGeneration || !current.cleaned || this.current !== current) {
        return this.#cleanupGenerationConflict(current);
      }
      if (!clean) {
        current.profileCleaned = false;
        // Retained failure state stays marked whenever the marker was removed
        // before a failed profile operation.
        if (!current.markerActive) await this.#restoreProfileMarker(current);
        current.stopping = false;
        return false;
      }
      current.profileCleaned = true;
      current.profileCleanupPending = false;
      current.stopping = false;
      if (this.current === current) this.current = null;
      return true;
    });
    current.cleanupPromise = promise;
    try {
      const clean = await promise;
      // A transient failure or deferral remains retryable instead of being
      // memoized as a permanent result. Full success is latched above.
      if (!clean && current.cleanupPromise === promise) current.cleanupPromise = null;
      return clean;
    } catch {
      if (current.cleanupPromise === promise) current.cleanupPromise = null;
      current.stopping = false;
      return false;
    }
  }

  #cleanupDetachedFailure(failure) {
    if (this.cleanupFailurePromise && this.cleanupFailurePromiseOwner === failure) {
      return this.cleanupFailurePromise;
    }
    const promise = this.#cleanupProfile(failure.profile, failure.temp);
    this.cleanupFailurePromise = promise;
    this.cleanupFailurePromiseOwner = failure;
    const clearOwner = () => {
      if (this.cleanupFailurePromiseOwner !== failure) return;
      this.cleanupFailurePromise = null;
      this.cleanupFailurePromiseOwner = null;
    };
    promise.then((clean) => {
      // Clear the failure only after every cleanup step has finished, so a new
      // start cannot race a delayed unregister from this older generation.
      if (clean && this.cleanupFailure === failure) this.cleanupFailure = null;
      clearOwner();
    }, clearOwner);
    return promise;
  }

  async #cleanupProfile(profileDir, temp) {
    const unregistered = await this.#unregisterProfile(profileDir);
    const removed = !temp || await this.#removeProfile(profileDir);
    return unregistered && removed;
  }

  async #unregisterProfile(profileDir) {
    try {
      await this.unregisterTempDirImpl(profileDir);
      return true;
    } catch {
      return false;
    }
  }

  async #removeProfile(profileDir) {
    try {
      await this.rmImpl(profileDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      return true;
    } catch {
      return false;
    }
  }

  async #within(promise, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      Promise.resolve(promise).then(
        (value) => finish({ completed: true, value }),
        (error) => finish({ completed: true, error }),
      );
      const timer = setTimeout(() => finish({ completed: false }), Math.max(0, timeoutMs));
    });
  }

  async #waitForExit(child, timeoutMs = this.exitTimeoutMs) {
    if (hasExited(child)) return true;
    return new Promise((resolve) => {
      let timer = null;
      const finish = (exited) => {
        if (timer) clearTimeout(timer);
        if (typeof child.off === 'function') child.off('exit', onExit);
        else child.removeListener?.('exit', onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      child.once('exit', onExit);
      timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      if (hasExited(child)) finish(true);
    });
  }
}
