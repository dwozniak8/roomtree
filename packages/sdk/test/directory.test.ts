import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, test } from 'vitest';
import { uploadDirectory } from '../src/directory.js';
import { createDrive, type DirectoryProgress, filesFromEvent } from '../src/drive.js';

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

type Answer = { status: number; body?: object };

/** A small drive in memory. `fail` can answer a request before it does. */
async function fakeDrive(
  fail: (step: string, name: string) => Answer | undefined = () => undefined,
) {
  const names = new Map<string, string>();
  const stored = new Map<string, string>();
  const seen = { running: 0, most: 0, deleted: [] as string[], folderIds: new Set<unknown>() };
  const server = createServer(async (request, response) => {
    const answer = ({ status, body }: Answer) => {
      const type = status < 400 ? 'application/json' : 'application/problem+json';
      response.writeHead(status, body && { 'content-type': type });
      response.end(body && JSON.stringify(body));
    };
    const { method = '', url = '' } = request;
    const content = await text(request);
    if (method === 'POST') {
      seen.running += 1;
      seen.most = Math.max(seen.most, seen.running);
      const { name, folderPath = [], folderId } = JSON.parse(content);
      seen.folderIds.add(folderId);
      const path = [...folderPath, name].join('/');
      const id = `f${names.size}`;
      names.set(id, path);
      const failure = fail('announce', path);
      if (failure) seen.running -= 1;
      answer(failure ?? { status: 201, body: { id } });
      return;
    }
    const id = url.split('/')[3] as string;
    const path = names.get(id) as string;
    if (method === 'DELETE') {
      seen.deleted.push(path);
      answer({ status: 204 });
      return;
    }
    await sleep(5);
    const failure = fail('send', path);
    if (!failure) stored.set(path, content);
    if (failure?.status !== 503) seen.running -= 1;
    answer(failure ?? { status: 200, body: { id, name: path } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { drive: createDrive({ baseUrl, token: () => 'token' }), stored, seen };
}

/** As a browser gives it for `<input webkitdirectory>`. */
function chosen(path: string, content = path) {
  const file = new File([content], path.split('/').at(-1) as string);
  return Object.assign(file, { webkitRelativePath: path });
}
const many = (count: number) => Array.from({ length: count }, (_, i) => chosen(`d/${i % 3}/${i}`));

test('a directory is sent with its paths, four files at a time', async () => {
  const { drive, stored, seen } = await fakeDrive();
  const files = many(30);
  const progress: DirectoryProgress[] = [];
  const { uploaded, failed } = await drive.uploadDirectory({
    roomId: 'r1',
    folderId: 'top',
    files,
    onProgress: (now) => progress.push(now),
  });
  expect(failed).toEqual([]);
  expect(uploaded).toHaveLength(30);
  expect(Object.fromEntries(stored)).toEqual(
    Object.fromEntries(files.map((file) => [file.webkitRelativePath, file.webkitRelativePath])),
  );
  expect(seen.most).toBe(4);
  expect([...seen.folderIds]).toEqual(['top']);
  const totalBytes = files.reduce((sum, { size }) => sum + size, 0);
  const totals = { totalBytes, totalFiles: 30, failedFiles: 0 };
  expect(progress[0]).toMatchObject(totals);
  expect(progress.at(-1)).toEqual({ ...totals, sentBytes: totalBytes, uploadedFiles: 30 });
  const sent = progress.map(({ sentBytes }) => sentBytes);
  expect(sent).toEqual(sent.toSorted((a, b) => a - b));
});

test('every kind of path is understood', async () => {
  const { drive, stored } = await fakeDrive();
  const files = [
    new File(['1'], 'plain'),
    chosen('dir/chosen'),
    { file: new Blob(['5']), path: 'dir/sub/own' },
  ];
  const { failed } = await drive.uploadDirectory({ roomId: 'r1', files });
  expect(failed).toEqual([]);
  expect([...stored.keys()].sort()).toEqual(['dir/chosen', 'dir/sub/own', 'plain']);
  const nothing = await drive.uploadDirectory({ roomId: 'r1', files: [] });
  expect(nothing).toEqual({ uploaded: [], failed: [] });
});

test('failures are repeated, reported, and do not stop the others', async () => {
  let broken = true;
  let attempts = 0;
  const { drive, stored, seen } = await fakeDrive((step, path) => {
    if (path === 'd/0/3' && step === 'send' && attempts++ === 0) {
      return { status: 503, body: { status: 503, code: 'service_unavailable' } };
    }
    if (broken && path === 'd/1/4' && step === 'announce') {
      return { status: 422, body: { status: 422, code: 'space_full' } };
    }
    if (broken && path === 'd/2/5' && step === 'send') {
      return { status: 422, body: { status: 422, code: 'size_mismatch' } };
    }
    return undefined;
  });
  const files = many(12);
  const options = { roomId: 'r1', retryDelayMs: 1 };
  let last: DirectoryProgress | undefined;
  const { uploaded, failed } = await drive.uploadDirectory({
    ...options,
    files,
    onProgress: (progress) => {
      last = progress;
    },
  });
  expect(uploaded).toHaveLength(10);
  expect(attempts).toBe(2);
  expect(failed).toHaveLength(2);
  expect(failed).toContainEqual({
    file: files[4],
    path: 'd/1/4',
    error: expect.objectContaining({ code: 'space_full' }),
  });
  expect(seen.deleted).toEqual(['d/2/5']);
  expect(last).toMatchObject({ uploadedFiles: 10, failedFiles: 2, sentBytes: 52 });

  broken = false;
  const again = await drive.uploadDirectory({ ...options, files: failed });
  expect(again.failed).toEqual([]);
  expect(stored.size).toBe(12);
});

test('the bytes of a file that failed in the middle do not count as sent', async () => {
  const sent: number[] = [];
  const { failed } = await uploadDirectory(
    async ({ file, name, onProgress }) => {
      onProgress?.({ sentBytes: 2, totalBytes: file.size });
      if (name === 'bad') throw new Error('lost');
      onProgress?.({ sentBytes: file.size, totalBytes: file.size });
      return { data: {} as never };
    },
    {
      roomId: 'r1',
      files: [chosen('d/bad', '12345'), chosen('d/good', '123')],
      onProgress: ({ sentBytes }) => sent.push(sentBytes),
    },
  );
  expect(failed.map(({ path }) => path)).toEqual(['d/bad']);
  expect(Math.max(...sent)).toBeLessThanOrEqual(5);
  expect(sent.at(-1)).toBe(3);
});

test('after an abort, the files that were not sent are reported', async () => {
  const { drive, stored, seen } = await fakeDrive();
  const controller = new AbortController();
  const files = many(40);
  const { uploaded, failed } = await drive.uploadDirectory({
    roomId: 'r1',
    files,
    signal: controller.signal,
    onProgress: ({ uploadedFiles }) => {
      if (uploadedFiles === 6) controller.abort(new Error('stopped'));
    },
  });
  expect(uploaded.length).toBeGreaterThanOrEqual(6);
  expect(uploaded.length).toBeLessThan(11);
  expect(uploaded.length + failed.length).toBe(40);
  expect(failed.every(({ error }) => error instanceof Error && error.message === 'stopped')).toBe(
    true,
  );
  const paths = failed.map(({ path }) => path);
  // What was announced but not finished is deleted again.
  expect(seen.deleted.length).toBeLessThanOrEqual(4);
  for (const path of seen.deleted) expect(paths).toContain(path);
  for (const { name } of uploaded) expect(stored.has(name)).toBe(true);

  const none = await drive.uploadDirectory({ roomId: 'r1', files, signal: controller.signal });
  expect([none.uploaded.length, none.failed.length]).toEqual([0, 40]);
});

test('files come from the event of an input, without those of the system', async () => {
  const files = [
    chosen('d/a.txt'),
    chosen('d/.DS_Store'),
    chosen('d/Thumbs.db'),
    new File([], 'b'),
  ];
  const event = { type: 'change', target: { files } };
  expect(await filesFromEvent(event)).toEqual([
    { file: files[0], path: 'd/a.txt' },
    { file: files[3], path: 'b' },
  ]);
  expect(await filesFromEvent({ target: { files: null } })).toEqual([]);
});
