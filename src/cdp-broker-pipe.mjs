import { EventEmitter } from 'node:events';

export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const NULL_FRAME = Buffer.from([0]);

/**
 * Chromium's remote-debugging-pipe transport.
 *
 * Chrome reads CDP JSON from fd 3 and writes null-terminated CDP JSON to fd 4.
 * The parent therefore writes to child.stdio[3] and reads child.stdio[4].
 * No TCP socket is created by this transport. maxMessageBytes includes the
 * terminating NUL, so a payload of maxMessageBytes - 1 bytes is the exact
 * accepted boundary.
 */
export class PipeCdpTransport extends EventEmitter {
  constructor({ readable, writable, maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES } = {}) {
    super();
    if (!readable || !writable) {
      throw new Error('remote-debugging-pipe requires readable fd 4 and writable fd 3 streams.');
    }
    if (!Number.isInteger(maxMessageBytes) || maxMessageBytes < 1) {
      throw new Error('maxMessageBytes must be a positive integer.');
    }
    this.readable = readable;
    this.writable = writable;
    this.maxMessageBytes = maxMessageBytes;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.closeEmitted = false;
    this.writeCleanups = new Set();
    this.onData = (chunk) => this.#consume(chunk);
    this.onReadableError = (error) => {
      if (this.closed) return;
      this.emit('error', error);
      this.close();
    };
    this.onWritableError = (error) => {
      if (this.closed) return;
      this.emit('error', error);
      this.close();
    };
    this.onReadableClose = () => this.close();
    this.onWritableClose = () => this.close();
    readable.on('data', this.onData);
    readable.on('error', this.onReadableError);
    readable.once('close', this.onReadableClose);
    writable.on('error', this.onWritableError);
    writable.once('close', this.onWritableClose);
    // A transport can fail before its consumer attaches an error listener.
    this.on('error', () => {});
  }

  async send(message) {
    if (this.closed) throw new Error('CDP pipe is closed.');
    const json = typeof message === 'string' ? message : JSON.stringify(message);
    if (typeof json !== 'string') throw new Error('CDP pipe message must be JSON serializable.');
    const payload = Buffer.from(json, 'utf8');
    if (payload.length + 1 > this.maxMessageBytes) {
      throw new Error('CDP pipe message exceeds the configured bound.');
    }
    const frame = Buffer.concat([payload, NULL_FRAME], payload.length + 1);
    if (this.writable.write(frame) === false) {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          this.writeCleanups.delete(cleanup);
          this.writable.off('drain', onDrain);
          this.writable.off('error', onError);
          this.writable.off('close', onClose);
        };
        const onDrain = () => { cleanup(); resolve(); };
        const onError = (error) => { cleanup(); reject(error); };
        const onClose = () => { cleanup(); reject(new Error('CDP pipe closed while writing.')); };
        this.writeCleanups.add(cleanup);
        this.writable.once('drain', onDrain);
        this.writable.once('error', onError);
        this.writable.once('close', onClose);
      });
    }
  }

  #boundsError() {
    this.emit('error', new Error('CDP pipe message exceeds the configured bound.'));
    this.close();
  }

  #consume(chunk) {
    if (this.closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length && !this.closed) {
      const frameEnd = bytes.indexOf(NULL_FRAME, offset);
      if (frameEnd === -1) {
        const fragment = bytes.subarray(offset);
        // Include the possible future NUL in the bound before allocating or
        // retaining the fragment. This also bounds an unterminated stream.
        if (this.buffer.length + fragment.length + 1 > this.maxMessageBytes) {
          this.#boundsError();
          return;
        }
        this.buffer = this.buffer.length === 0
          ? fragment
          : Buffer.concat([this.buffer, fragment], this.buffer.length + fragment.length);
        offset = bytes.length;
        continue;
      }

      const fragment = bytes.subarray(offset, frameEnd);
      const completeBytes = this.buffer.length + fragment.length + 1;
      // Check every complete frame, including a frame coalesced with later
      // frames in the same chunk, before parsing or emitting it.
      if (completeBytes > this.maxMessageBytes) {
        this.#boundsError();
        return;
      }
      const frame = this.buffer.length === 0
        ? fragment
        : Buffer.concat([this.buffer, fragment], this.buffer.length + fragment.length);
      this.buffer = Buffer.alloc(0);
      offset = frameEnd + 1;
      if (frame.length > 0) {
        try {
          this.emit('message', JSON.parse(frame.toString('utf8')));
        } catch {
          this.emit('error', new Error('CDP pipe received malformed JSON.'));
        }
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.readable.off('data', this.onData);
    this.readable.off('close', this.onReadableClose);
    this.writable.off('close', this.onWritableClose);
    // Keep the guarded error handlers attached: a destroyed OS pipe can emit a
    // late ECONNRESET/EPIPE, which must not become an uncaught exception. Both
    // handlers return immediately once closed, so late errors are not re-emitted.
    for (const cleanup of [...this.writeCleanups]) cleanup();
    this.writeCleanups.clear();
    try { this.readable.destroy(); } catch {}
    // A readable fd4 close/error must always release the parent's writable
    // fd3, even when the consumer does not call close() explicitly.
    try { this.writable.end(); } catch {}
    if (!this.closeEmitted) {
      this.closeEmitted = true;
      this.emit('close');
    }
  }
}

export function pipeTransportFromChild(child) {
  if (!child?.stdio || !child.stdio[3] || !child.stdio[4]) {
    throw new Error('Chrome was not spawned with remote-debugging-pipe file descriptors 3 and 4.');
  }
  return new PipeCdpTransport({
    readable: child.stdio[4],
    writable: child.stdio[3],
  });
}

export default PipeCdpTransport;
