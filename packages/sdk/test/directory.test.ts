import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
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
    if (method === 'GET') {
      answer(fail('get', path) ?? { status: 200, body: { id, name: path } });
      return;
    }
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
  expect(uploaded[0]).toEqual({
    path: uploaded[0]?.data?.name,
    id: uploaded[0]?.data?.id,
    data: { id: expect.any(String), name: expect.any(String) },
  });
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
  for (const { path } of uploaded) expect(stored.has(path)).toBe(true);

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

const problem = (status: number, code: string) => ({ status, body: { status, code } });

test.each([
  ['announce', problem(403, 'insufficient_role'), 1],
  ['announce', problem(401, 'token_expired'), 1],
  ['announce', problem(404, 'room_not_found'), 1],
  ['announce', problem(404, 'folder_not_found'), 1],
  ['announce', problem(503, 'service_unavailable'), 3],
  ['send', problem(403, 'insufficient_role'), 1],
] as const)('nothing more is tried after %s was answered with %o', async (at, answer, attempts) => {
  const tried: string[] = [];
  const { drive, stored } = await fakeDrive((step, path) => {
    if (step === at) tried.push(path);
    return step === at && stored.size >= 6 ? answer : undefined;
  });
  const files = many(100);
  const progress: DirectoryProgress[] = [];
  const { uploaded, failed } = await drive.uploadDirectory({
    roomId: 'r1',
    files,
    retries: 2,
    retryDelayMs: 1,
    onProgress: (now) => progress.push(now),
  });
  // The four that were running, and no others.
  expect(tried.length).toBeLessThanOrEqual(uploaded.length + 4 * attempts);
  expect([...uploaded, ...failed].map(({ path }) => path).sort()).toEqual(
    files.map((file) => file.webkitRelativePath).sort(),
  );
  for (const { error } of failed) expect(error).toMatchObject(answer.body);
  expect(progress.at(-1)).toMatchObject({
    uploadedFiles: uploaded.length,
    failedFiles: failed.length,
  });
});

test.each([408, 502, 503, 504])(
  'content that always gets %i stops only its file',
  async (status) => {
    const { drive, stored } = await fakeDrive((step, path) =>
      step === 'send' && path === 'd/0/0' ? problem(status, 'unexpected_response') : undefined,
    );
    const { uploaded, failed } = await drive.uploadDirectory({
      roomId: 'r1',
      files: many(30),
      retries: 1,
      retryDelayMs: 1,
    });
    expect(failed.map(({ path }) => path)).toEqual(['d/0/0']);
    expect([uploaded.length, stored.size]).toEqual([29, 29]);
  },
);

test('nothing more is tried after the connection was lost', async () => {
  const lost = new TypeError('fetch failed');
  const send = vi.fn(async ({ name }: { name?: string | undefined }) => {
    if (Number(name) >= 6) throw lost;
    return { data: { id: name } as never };
  });
  const { uploaded, failed } = await uploadDirectory(send, { roomId: 'r1', files: many(100) });
  expect([uploaded.length, failed.length]).toEqual([6, 94]);
  expect(send.mock.calls.length).toBeLessThanOrEqual(10);
  for (const { error } of failed) expect(error).toBe(lost);
});

test('a problem of one file does not stop the others', async () => {
  const gone = Object.assign(chosen('d/gone'), {
    // As in a browser when the file was deleted or changed after it had been chosen.
    slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }),
  });
  const send = async ({ name }: { name?: string | undefined }) => {
    if (!name) throw new TypeError('The file has no name');
    if (name === 'gone') throw new TypeError('The connection failed');
    if (name === 'big') return { error: { status: 422, code: 'file_too_large' } as never };
    return { data: { id: name } as never };
  };
  const files = [gone, chosen('d/big'), { file: new Blob(['x']), path: 'd/' }, ...many(20)];
  const { uploaded, failed } = await uploadDirectory(send, { roomId: 'r1', files });
  expect(uploaded).toHaveLength(20);
  expect(failed.map(({ path }) => path).sort()).toEqual(['d/', 'd/big', 'd/gone']);
  expect(failed.find(({ path }) => path === 'd/gone')?.error).toMatchObject({
    message: 'NotReadableError',
  });
});

test('a file that is stored counts as uploaded, also when its details do not load', async () => {
  const { drive } = await fakeDrive((step, path) => {
    if (path !== 'd/1/1') return undefined;
    if (step === 'send') return problem(409, 'file_already_uploaded');
    return step === 'get' ? problem(500, 'internal_error') : undefined;
  });
  const files = many(3);
  const totalBytes = files.reduce((sum, { size }) => sum + size, 0);
  let last: DirectoryProgress | undefined;
  const { uploaded, failed } = await drive.uploadDirectory({
    roomId: 'r1',
    files,
    onProgress: (now) => {
      last = now;
    },
  });
  expect(failed).toEqual([]);
  expect(uploaded).toContainEqual({ path: 'd/1/1', id: expect.any(String), data: null });
  expect(last).toMatchObject({ uploadedFiles: 3, failedFiles: 0, sentBytes: totalBytes });
});

test('an exception in onProgress changes nothing but is reported', async () => {
  const { drive, stored } = await fakeDrive();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const broken = new Error('broken callback');
    const files = many(12);
    const { uploaded, failed } = await drive.uploadDirectory({
      roomId: 'r1',
      files,
      onProgress: () => {
        throw broken;
      },
    });
    expect([uploaded.length, failed.length, stored.size]).toEqual([12, 0, 12]);
    expect(log).toHaveBeenCalledWith(broken);
  } finally {
    log.mockRestore();
  }
});

/** An entry of a drop, as the browser gives it. A directory gives its files two at a time. */
const fileEntry = (fullPath: string, error?: Error) => ({
  isDirectory: false,
  fullPath,
  file: (resolve: (file: File) => void, reject: (error: Error) => void) =>
    error ? reject(error) : resolve(new File(['x'], fullPath.split('/').at(-1) as string)),
});
const directoryEntry = (fullPath: string, entries: object[], error?: Error) => ({
  isDirectory: true,
  fullPath,
  createReader: () => {
    const rest = [...entries];
    return {
      readEntries: (resolve: (entries: object[]) => void, reject: (error: Error) => void) =>
        error && !rest.length ? reject(error) : resolve(rest.splice(0, 2)),
    };
  },
});
const item = (entry: object | null, file: File | null = null) => ({
  kind: 'file',
  webkitGetAsEntry: () => entry,
  getAsFile: () => file,
});

test('what cannot be read in a drop is reported with the other failures', async () => {
  const [locked, denied] = [new Error('locked'), new Error('denied')];
  const files = await filesFromEvent({
    dataTransfer: {
      items: [
        item(
          directoryEntry('/d', [
            fileEntry('/d/1'),
            fileEntry('/d/2', locked),
            fileEntry('/d/3'),
            directoryEntry('/d/sub', [fileEntry('/d/sub/4')], denied),
          ]),
        ),
      ],
    },
  });
  const unreadable = [
    { file: undefined, path: 'd/2', error: locked },
    { file: undefined, path: 'd/sub', error: denied },
  ];
  const { drive, stored } = await fakeDrive();
  const { uploaded, failed } = await drive.uploadDirectory({ roomId: 'r1', files });
  expect(uploaded).toHaveLength(3);
  expect([...stored.keys()].sort()).toEqual(['d/1', 'd/3', 'd/sub/4']);
  expect(failed).toEqual(unreadable);
  // They can be passed in again like all others.
  let last: DirectoryProgress | undefined;
  const again = await drive.uploadDirectory({
    roomId: 'r1',
    files: failed,
    onProgress: (now) => {
      last = now;
    },
  });
  expect(again).toEqual({ uploaded: [], failed: unreadable });
  expect(last).toMatchObject({ failedFiles: 2, totalFiles: 2, totalBytes: 0 });
});

test('a dropped file without an entry is not lost', async () => {
  const file = new File(['x'], 'pasted.png');
  const items = [
    item(null, file),
    { kind: 'string', webkitGetAsEntry: () => null, getAsFile: () => null },
    item(fileEntry('/a')),
    item(null),
  ];
  const found = filesFromEvent({ dataTransfer: { items } });
  // The browser empties the list when the event handler ends.
  items.length = 0;
  expect(await found).toEqual([
    { file, path: 'pasted.png' },
    { file: expect.any(File), path: 'a' },
    { file: undefined, path: '', error: expect.any(Error) },
  ]);
});
