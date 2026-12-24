import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { collectGarbage } from '@roomtree/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { createDrive } from '../src/drive.js';

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void> | void;

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A server that answers the requests in order, and remembers them. */
async function script(...handlers: Handler[]) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const handler = handlers.shift();
    if (!handler) response.writeHead(500).end();
    else void handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { requests, drive: createDrive({ baseUrl, token: () => 'token' }) };
}

const json =
  (status: number, body: object): Handler =>
  async (request, response) => {
    await text(request);
    const type = status < 400 ? 'application/json' : 'application/problem+json';
    response.writeHead(status, { 'content-type': type }).end(JSON.stringify(body));
  };
const problem = (status: number, code: string) => json(status, { status, code });
const drop: Handler = (request) => {
  request.destroy();
};

const announced = json(201, { id: 'f1' });
const upload = { roomId: 'r1', file: new File(['hello'], 'a.txt', { type: 'text/plain' }) };
const quick = { ...upload, retryDelayMs: 1 };

test('a file is announced, then sent', async () => {
  let input: unknown;
  let sent = '';
  const { requests, drive } = await script(
    async (request, response) => {
      input = JSON.parse(await text(request));
      await announced(request, response);
    },
    async (request, response) => {
      expect(request.headers.authorization).toBe('Bearer token');
      expect(request.headers['content-length']).toBe('5');
      sent = await text(request);
      response.setHeader('content-type', 'application/json');
      response.end('{"id":"f1","sha256":"x"}');
    },
  );
  const progress: number[] = [];
  const { data, error } = await drive.uploadFile({
    ...upload,
    metadata: { a: 1 },
    onProgress: ({ sentBytes, totalBytes }) => progress.push(sentBytes, totalBytes),
  });
  expect(error).toBeUndefined();
  expect(data).toEqual({ id: 'f1', sha256: 'x' });
  expect(input).toEqual({
    name: 'a.txt',
    size: 5,
    contentType: 'text/plain',
    metadata: { a: 1 },
  });
  expect(sent).toBe('hello');
  expect(progress.slice(-2)).toEqual([5, 5]);
  expect(requests).toEqual(['POST /v1/rooms/r1/files', 'PUT /v1/files/f1/content']);
});

test('a file is announced for a folder', async () => {
  let input: unknown;
  const { drive } = await script(
    async (request, response) => {
      input = JSON.parse(await text(request));
      await announced(request, response);
    },
    json(200, { id: 'f1' }),
  );
  await drive.uploadFile({ ...upload, folderId: 'd1', folderPath: ['a', 'b'] });
  expect(input).toMatchObject({ name: 'a.txt', folderId: 'd1', folderPath: ['a', 'b'] });
});

test('a transfer is repeated after a lost connection and while a dependency is down', async () => {
  const { requests, drive } = await script(
    problem(503, 'service_unavailable'),
    announced,
    drop,
    problem(503, 'service_unavailable'),
    json(200, { id: 'f1' }),
  );
  expect((await drive.uploadFile(quick)).data).toEqual({ id: 'f1' });
  expect(requests).toHaveLength(5);
});

test('a repeated transfer that had already succeeded is a success', async () => {
  const { requests, drive } = await script(
    announced,
    drop,
    problem(409, 'file_already_uploaded'),
    json(200, { id: 'f1', sha256: 'x' }),
  );
  expect((await drive.uploadFile(quick)).data).toEqual({ id: 'f1', sha256: 'x' });
  expect(requests.at(-1)).toBe('GET /v1/files/f1');
});

test('a file that is known to be stored is never deleted', async () => {
  const failing = await script(
    announced,
    drop,
    problem(409, 'file_already_uploaded'),
    problem(503, 'service_unavailable'),
    problem(503, 'service_unavailable'),
  );
  const { error } = await failing.drive.uploadFile({ ...quick, retries: 1 });
  expect(error?.code).toBe('service_unavailable');
  expect(failing.requests.filter((request) => request.startsWith('DELETE'))).toEqual([]);

  const lost = await script(announced, problem(409, 'file_already_uploaded'), drop, drop);
  await expect(lost.drive.uploadFile({ ...quick, retries: 1 })).rejects.toThrow();
  expect(lost.requests.filter((request) => request.startsWith('DELETE'))).toEqual([]);
});

test('an error that would not go away is not repeated', async () => {
  const full = await script(problem(422, 'space_full'));
  expect((await full.drive.uploadFile(quick)).error?.code).toBe('space_full');
  expect(full.requests).toHaveLength(1);
});

test('a transfer that fails for good gives the reserved space back', async () => {
  const { requests, drive } = await script(
    announced,
    problem(503, 'service_unavailable'),
    problem(503, 'service_unavailable'),
    (_request, response) => void response.writeHead(204).end(),
  );
  const { error } = await drive.uploadFile({ ...quick, retries: 1 });
  expect(error?.code).toBe('service_unavailable');
  expect(requests.at(-1)).toBe('DELETE /v1/files/f1');
});

test('an answer from a proxy is a problem too', async () => {
  const { drive } = await script(announced, (_request, response) => {
    response.writeHead(413, { 'content-type': 'text/html' }).end('<h1>Too large</h1>');
  });
  const { error } = await drive.uploadFile(quick);
  expect(error).toMatchObject({ status: 413, code: 'unexpected_response' });
});

test('an upload can be aborted', async () => {
  const controller = new AbortController();
  const { requests, drive } = await script(
    announced,
    () => controller.abort(new Error('stopped')),
    (_request, response) => void response.writeHead(204).end(),
  );
  await expect(drive.uploadFile({ ...quick, signal: controller.signal })).rejects.toThrow(
    'stopped',
  );
  expect(requests.at(-1)).toBe('DELETE /v1/files/f1');
});

test('an exception in onProgress does not send the file again', async () => {
  const { requests, drive } = await script(announced, json(200, { id: 'f1' }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const broken = new Error('broken callback');
    const onProgress = () => {
      throw broken;
    };
    expect((await drive.uploadFile({ ...quick, onProgress })).data).toEqual({ id: 'f1' });
    expect(requests).toHaveLength(2);
    expect(log).toHaveBeenCalledWith(broken);
  } finally {
    log.mockRestore();
  }
});

test('a signal ends a request also after a garbage collection', async () => {
  const closed: string[] = [];
  /** Sends the headers and the first byte, and then nothing. */
  const stall =
    (type: string): Handler =>
    (request, response) => {
      request.resume();
      response.on('close', () => closed.push(request.method ?? ''));
      response.writeHead(200, { 'content-type': type }).write('{');
    };
  const later = async (controller: AbortController) => {
    await sleep(200);
    await collectGarbage();
    controller.abort(new Error('Enough'));
  };
  const inTime = <T>(work: Promise<T>) =>
    Promise.race([work, sleep(3_000, 'still waiting', { ref: false })]);

  const { drive } = await script(
    stall('application/octet-stream'),
    announced,
    stall('application/json'),
  );
  const download = new AbortController();
  const { data } = await drive.GET('/v1/files/{id}/content', {
    params: { path: { id: 'f1' } },
    parseAs: 'stream',
    signal: download.signal,
  });
  const parts = (data as unknown as ReadableStream<Uint8Array>).getReader();
  await parts.read();
  const next = parts.read().catch((error) => error.message);
  await later(download);
  expect(await inTime(next)).toBe('Enough');

  const sending = new AbortController();
  const sent = drive
    .uploadFile({ ...quick, signal: sending.signal })
    .catch((error) => error.message);
  await later(sending);
  expect(await inTime(sent)).toBe('Enough');
  await vi.waitFor(() => expect(closed).toEqual(['GET', 'PUT']));
}, 15_000);
