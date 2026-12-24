import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, createServer } from 'node:net';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { StartupError } from '@roomtree/service-kit';
import type { TestStorage } from '@roomtree/testing';
import { beforeAll, describe, expect, inject, test } from 'vitest';
import { createStorage, type Storage, type StorageSettings } from '../src/storage.js';

const never = new AbortController().signal;
const settingsOf = (name: 'storage' | 'otherStorage'): StorageSettings => ({
  ...(inject(name) satisfies TestStorage),
  region: 'us-east-1',
  bucket: `test-${randomUUID()}`,
  forcePathStyle: true,
});

/** A stream of `size` bytes that is read lazily. */
const bytes = (size: number) =>
  Readable.from(
    (function* () {
      const chunk = Buffer.alloc(65_536, 'x');
      for (let left = size; left > 0; left -= chunk.length) yield chunk.subarray(0, left);
    })(),
    { objectMode: false },
  );

const read = async (storage: Storage, key: string, range?: { start: number; end: number }) => {
  const body = await storage.get(key, range, never);
  return body && buffer(body);
};

describe.each([
  ['Versity Gateway', 'storage'],
  ['Garage', 'otherStorage'],
] as const)('%s', (_product, name) => {
  const settings = settingsOf(name);
  const storage = createStorage(settings);
  beforeAll(() => storage.prepare());

  test('replicas that start together create the bucket once', async () => {
    const fresh = settingsOf(name);
    const replicas = [createStorage(fresh), createStorage(fresh)];
    await Promise.all(replicas.map((replica) => replica.prepare()));
    await replicas[0]?.prepare();
  });

  test('refused credentials are explained without the secret', async () => {
    const wrong = { ...settings, secretAccessKey: 'wrong-secret-value' };
    const error = await createStorage(wrong)
      .prepare()
      .catch((reason) => reason);
    expect(error).toBeInstanceOf(StartupError);
    expect(error.message).toMatch(/refused access to the bucket.*S3_SECRET_ACCESS_KEY/);
    expect(error.message).not.toContain('wrong-secret-value');
  });

  test('content is stored, read in full or in part, and deleted', async () => {
    const key = randomUUID();
    await storage.put(key, 10, Readable.from([Buffer.from('0123456789')]), never);
    expect(String(await read(storage, key))).toBe('0123456789');
    expect(String(await read(storage, key, { start: 2, end: 4 }))).toBe('234');
    await storage.delete(key);
    await storage.delete(key);
    expect(await read(storage, key)).toBeNull();
  });

  test('empty and large content arrives complete', async () => {
    const [empty, large] = [randomUUID(), randomUUID()];
    await storage.put(empty, 0, bytes(0), never);
    await storage.put(large, 20_000_000, bytes(20_000_000), never);
    expect((await read(storage, empty))?.length).toBe(0);
    expect((await read(storage, large))?.length).toBe(20_000_000);
  });

  test('a body that fails or is aborted leaves nothing behind', async () => {
    const [failing, aborted] = [randomUUID(), randomUUID()];
    const broken = Readable.from(
      (async function* () {
        yield Buffer.alloc(100_000);
        throw new Error('the client is gone');
      })(),
    );
    await expect(storage.put(failing, 200_000, broken, never)).rejects.toThrow(
      'the client is gone',
    );
    const controller = new AbortController();
    const endless = new Readable({ read() {} });
    const put = storage.put(aborted, 200_000, endless, controller.signal);
    endless.push(Buffer.alloc(100_000));
    setTimeout(() => controller.abort(new Error('too slow')), 50);
    await expect(put).rejects.toThrow('too slow');
    expect(await read(storage, failing)).toBeNull();
    expect(await read(storage, aborted)).toBeNull();
  });
});

test('running downloads do not block others, however many there are', async () => {
  // Stands in for the storage: many stalled downloads through Docker Desktop exhaust its buffers.
  const stalling = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-length': 10 }).write('x');
  });
  await new Promise<void>((resolve) => stalling.listen(0, '127.0.0.1', resolve));
  const { port } = stalling.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${port}`;
  const storage = createStorage({ ...settingsOf('storage'), endpoint }, { timeoutMs: 2_000 });
  // The SDK allows 50 by default.
  const bodies = await Promise.all(
    Array.from({ length: 60 }, () => storage.get('x', undefined, never)),
  );
  for (const body of bodies) body?.on('error', () => {}).destroy();
  stalling.closeAllConnections();
  stalling.close();
});

test('an unreachable storage is a problem at the start, and a 503 later', async () => {
  const storage = createStorage({ ...settingsOf('storage'), endpoint: 'http://127.0.0.1:1' });
  await expect(storage.prepare()).rejects.toThrow(/storage cannot be reached.*S3_ENDPOINT/);
  const unavailable = { code: 'service_unavailable' };
  await expect(storage.get('x', undefined, never)).rejects.toMatchObject(unavailable);
  await expect(storage.delete('x')).rejects.toMatchObject(unavailable);
  await expect(storage.put('x', 3, bytes(3), never)).rejects.toMatchObject(unavailable);
});

test('a storage that accepts connections but never answers does not hang drive', async () => {
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const { port } = silent.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${port}`;
  const storage = createStorage({ ...settingsOf('storage'), endpoint }, { timeoutMs: 100 });
  await expect(storage.get('x', undefined, never)).rejects.toMatchObject({
    code: 'service_unavailable',
  });
  silent.close();
});

test.each([
  ['is usable, so another replica made it', 200],
  ['belongs to someone else', 403],
])('a bucket that already exists %s', async (_case, status) => {
  // Versity Gateway answers this for a moment while another replica creates the same bucket.
  const exists = '<Error><Code>BucketAlreadyExists</Code></Error>';
  let isFirst = true;
  const taken = createHttpServer((request, response) => {
    if (request.method === 'PUT') return void response.writeHead(409).end(exists);
    response.writeHead(isFirst ? 404 : status).end();
    isFirst = false;
  });
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
  const { port } = taken.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${port}`;
  const start = createStorage({ ...settingsOf('storage'), endpoint }).prepare();
  if (status === 200) await start;
  else await expect(start).rejects.toThrow(/could not be created \(BucketAlreadyExists\)/);
  taken.closeAllConnections();
  taken.close();
});
