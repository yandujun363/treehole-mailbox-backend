import { Worker } from 'node:worker_threads';

export class ParseTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`email parsing timed out after ${timeoutMs}ms`);
    this.name = 'ParseTimeoutError';
    this.code = 'PARSE_TIMEOUT';
    this.status = 504;
  }
}

function toTransferable(raw) {
  if (raw instanceof ArrayBuffer) return raw;
  if (ArrayBuffer.isView(raw)) {
    return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  }
  return new TextEncoder().encode(String(raw)).buffer;
}

/**
 * Parse in a worker thread so a malformed/expensive message cannot block the
 * main event loop. If the worker does not respond within timeoutMs it is
 * terminated and the promise rejects with ParseTimeoutError.
 */
export function parseEmailInWorker(mode, raw, { timeoutMs = 10_000, limits } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./parse-worker.js', import.meta.url));
    let settled = false;
    let timer;

    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      worker.terminate().catch(() => {});
      callback(value);
    };

    timer = setTimeout(
      () => settle(reject, new ParseTimeoutError(timeoutMs)),
      timeoutMs,
    );

    worker.once('message', (message) => {
      if (message?.ok) {
        settle(resolve, message.result);
      } else {
        settle(reject, new Error(message?.error || 'email parsing failed'));
      }
    });
    worker.once('error', (error) => settle(reject, error));
    worker.once('exit', (code) => {
      if (!settled) {
        settle(
          reject,
          new Error(`parse worker exited before responding (code ${code})`),
        );
      }
    });

    try {
      const buffer = toTransferable(raw);
      worker.postMessage({ mode, raw: buffer, limits }, [buffer]);
    } catch (error) {
      settle(reject, error);
    }
  });
}
