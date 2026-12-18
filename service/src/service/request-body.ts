import type { Readable } from 'stream';

/**
 * Wraps a Node readable as a pull-based web stream for a `fetch` body.
 *
 * Replaces `Readable.toWeb`. Bun's adapter (1.4.x) pushes every `data`
 * event straight into `controller.enqueue` with no check that the stream
 * is still open. When `fetch` cancels the body (abort, timeout, size
 * limit, or the file-server failing mid-upload) while a resume or flow
 * tick is already queued on the source, the next chunk throws
 * `TypeError: Invalid state: Controller is already closed` from an event
 * emitter. Nothing can catch that, so `uncaughtException` shuts the API
 * down and every in-flight upload on the instance fails with it.
 *
 * Here a chunk is only read when the consumer pulls, and never enqueued
 * after cancel.
 */
export function toRequestBody(source: Readable): ReadableStream<Uint8Array> {
  const chunks = source[Symbol.asyncIterator]();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      const { value, done } = await chunks.next();
      if (cancelled) return;
      if (done === true) controller.close();
      /* Copy: Buffers may share busboy's pool. */
      else controller.enqueue(new Uint8Array(value));
    },
    cancel(): void {
      cancelled = true;
      /* As Readable.toWeb's cancel did. No error argument: an `error`
       * event with no listener would itself be uncaught. */
      source.destroy();
    },
  });
}
