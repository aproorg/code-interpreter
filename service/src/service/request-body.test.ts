import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'stream';
import { toRequestBody } from './request-body';

const tick = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/* Readable.toWeb on Bun 1.4.x throws "Controller is already closed" from
 * an event emitter in both cases below; that crashed the API in production. */
describe('toRequestBody', () => {
  let uncaught: unknown[];
  const record = (error: unknown): void => { uncaught.push(error); };
  beforeEach(() => { uncaught = []; process.on('uncaughtException', record); });
  afterEach(() => { process.off('uncaughtException', record); });

  async function buffered(): Promise<PassThrough> {
    const source = new PassThrough();
    for (let i = 0; i < 40; i++) source.write(Buffer.alloc(16 * 1024));
    await tick(5);
    return source;
  }

  test('a resume queued before cancel does not throw', async () => {
    const source = await buffered();
    const reader = toRequestBody(source).getReader();
    source.resume();
    await reader.cancel('aborted');
    await tick();
    expect(uncaught).toEqual([]);
    expect(source.destroyed).toBe(true);
  });

  test('a read in flight when the body is cancelled does not throw', async () => {
    const source = await buffered();
    const reader = toRequestBody(source).getReader();
    void reader.read();
    await reader.cancel('aborted');
    await tick();
    expect(uncaught).toEqual([]);
  });

  test('streams the whole body through fetch', async () => {
    const server = Bun.serve({ port: 0, fetch: async req => new Response(String((await req.arrayBuffer()).byteLength)) });
    try {
      const source = new PassThrough();
      const sent = 20 * 1024 * 1024;
      source.end(Buffer.alloc(sent, 7));
      const response = await fetch(`http://localhost:${server.port}/`, {
        method: 'PUT',
        body: toRequestBody(source),
        duplex: 'half',
      } as RequestInit);
      expect(Number(await response.text())).toBe(sent);
    } finally {
      server.stop(true);
    }
  });
});
