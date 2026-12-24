import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { driveEnvironment } from './helpers.js';

// A larger run, as in docs/drive.md:
//   TRANSFERS=50 MEGABYTES=1024 pnpm --filter @roomtree/drive exec vitest run memory
const TRANSFERS = Number(process.env.TRANSFERS ?? 20);
const MEGABYTES = Number(process.env.MEGABYTES ?? 20);
const MB = 1024 * 1024;
const size = MEGABYTES * MB;
const chunk = Buffer.alloc(64 * 1024);

const zeros = () =>
  Readable.from(
    (function* () {
      for (let sent = 0; sent < size; sent += chunk.length) yield chunk;
    })(),
    { objectMode: false },
  );

/**
 * Stands in for the storage: takes and gives any amount without keeping it, so that a large run
 * measures drive, and needs no disk.
 */
const sink = createServer(async (request, response) => {
  if (request.method === 'GET') {
    response.writeHead(200, { 'content-length': size });
    await pipeline(zeros(), response).catch(() => {});
    return;
  }
  for await (const _ of request) {
    // Dropped.
  }
  response.end();
});

const run = promisify(execFile);
const memoryOf = async (pid: number) =>
  Number((await run('ps', ['-o', 'rss=', '-p', String(pid)])).stdout) / 1024;

test('memory does not grow with the size of the files', { timeout: 3_600_000 }, async ({
  signal,
}) => {
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
  const { variables, core, db, issuer } = await driveEnvironment({
    S3_ENDPOINT: `http://127.0.0.1:${(sink.address() as AddressInfo).port}`,
    MAX_FILE_BYTES: String(size),
    PORT: '0',
  });
  // The root `pnpm test` builds dist first.
  const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const child = spawn(process.execPath, [main], {
    env: variables,
    // If it inherited an output, a server that outlives a cancelled run would keep Vitest waiting.
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
    killSignal: 'SIGKILL',
  });
  child.on('error', () => {});
  const pid = child.pid as number;
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data) => {
      output += data;
    });
  }
  let peak = 0;
  const watch = setInterval(() => {
    memoryOf(pid).then(
      (memory) => {
        peak = Math.max(peak, memory);
      },
      () => {},
    );
  }, 100);
  try {
    await vi.waitFor(() => expect(output).toMatch(/listening at/), { timeout: 10_000 });
    const origin = output.match(/http:\/\/[\d.]+:\d+/)?.[0].replace('0.0.0.0', '127.0.0.1') ?? '';
    const headers = async () => ({
      authorization: `Bearer ${await issuer.sign({ role: 'member' })}`,
    });
    const me = await fetch(`${origin}/v1/me`, { headers: await headers() });
    const { room } = (await me.json()) as { room: { id: string } };
    const idle = await memoryOf(pid);
    const measured: Record<string, number> = { idle: Math.round(idle) };

    const measure = async (name: string, transfer: (index: number) => Promise<void>) => {
      peak = 0;
      const start = performance.now();
      await Promise.all(Array.from({ length: TRANSFERS }, (_, index) => transfer(index)));
      const seconds = (performance.now() - start) / 1000;
      measured[`${name} peak`] = Math.round(peak);
      measured[`${name} MB/s`] = Math.round((TRANSFERS * MEGABYTES) / seconds);
    };

    const expected = createHash('sha256');
    for await (const part of zeros()) expected.update(part);
    const sha256 = expected.digest('hex');
    const links: string[] = [];
    await measure('upload', async (index) => {
      const announced = await fetch(`${origin}/v1/rooms/${room.id}/files`, {
        method: 'POST',
        headers: { ...(await headers()), 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x', size }),
      });
      const { id } = (await announced.json()) as { id: string };
      const sent = await fetch(`${origin}/v1/files/${id}/content`, {
        method: 'PUT',
        headers: await headers(),
        body: zeros(),
        duplex: 'half',
      } as RequestInit);
      const file = (await sent.json()) as { sha256: string; links: { download: string } };
      expect(file.sha256).toBe(sha256);
      links[index] = file.links.download.replace('https://drive.example.com', origin);
    });
    await measure('download', async (index) => {
      const response = await fetch(links[index] as string);
      let received = 0;
      for await (const part of response.body ?? []) received += part.length;
      expect(received).toBe(size);
    });
    console.log(`${TRANSFERS} transfers of ${MEGABYTES} MB at once, in MB:`, measured);
    // All the content of a normal run is 400 MB. What remains is buffers of the running transfers.
    expect(peak - idle).toBeLessThan(300);
    expect(measured['upload peak']).toBeLessThan(idle + 300);
  } finally {
    clearInterval(watch);
    child.kill('SIGKILL');
    sink.closeAllConnections();
    sink.close();
    await Promise.all([core.$client.end(), db.$client.end()]);
  }
});
