import { parentPort } from 'node:worker_threads';
import { parseForIndex, parseForView } from './parse.js';

if (!parentPort) {
  throw new Error('parse-worker must run inside a Worker');
}

// Keep the listener active. The parent terminates the worker after receiving
// its single response (or after a timeout).
parentPort.on('message', async (message) => {
  try {
    const result =
      message.mode === 'view'
        ? await parseForView(message.raw)
        : await parseForIndex(message.raw, message.limits);
    parentPort.postMessage({ ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      error: error?.stack || error?.message || String(error),
    });
  }
});
