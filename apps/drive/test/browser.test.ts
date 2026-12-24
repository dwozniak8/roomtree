import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { type Browser, chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { sha256, type TestDrive, testDrive } from './helpers.js';

// Uses the Chrome that is installed, as on the runners of GitHub, instead of downloading one.
const browser: Browser | undefined = await chromium.launch({ channel: 'chrome' }).catch((error) => {
  if (process.env.CI) throw error;
  console.warn('Google Chrome is not installed, so the tests in a browser are skipped');
  return undefined;
});

const sdk = new URL('../../../packages/sdk/', import.meta.url);
const modules: Record<string, URL> = {
  '/openapi-fetch.js': new URL('node_modules/openapi-fetch/dist/index.mjs', sdk),
};

/** Paths that a script in a file has asked for. It must stay empty. */
const beacons: string[] = [];
let origin: string;
/** Plays the frontend of an adopter, with the SDK that the root `pnpm test` has built. */
const frontend = createServer(async (request, response) => {
  const path = request.url ?? '/';
  if (path.startsWith('/ran')) beacons.push(path);
  const file = modules[path] ?? (path.startsWith('/dist/') ? new URL(`.${path}`, sdk) : undefined);
  if (file) {
    response.setHeader('content-type', 'text/javascript');
    response.end(await readFile(fileURLToPath(file)));
    return;
  }
  response.setHeader('content-type', 'text/html');
  response.end(
    '<script type="importmap">{"imports":{"openapi-fetch":"/openapi-fetch.js"}}</script>',
  );
});

let drive: TestDrive;
let page: Page;
beforeAll(async () => {
  await new Promise<void>((resolve) => frontend.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(frontend.address() as AddressInfo).port}`;
  drive = await testDrive({ env: { CORS_ORIGINS: origin } });
});
beforeEach(async () => {
  page = (await browser?.newPage()) as Page;
  await page?.goto(origin);
});
afterAll(async () => {
  await browser?.close();
  frontend.closeAllConnections();
  frontend.close();
  await drive.close();
});

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test.runIf(browser)('files with scripts run nothing, wherever they are opened', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  const run = (name: string) => `fetch('${origin}/ran/${name}');new Image().src='${origin}/ran/i'`;
  const html = `<!doctype html><title>ran</title><script>${run('html')};document.title='ran'</script><img src=x onerror="${run('attribute')}">`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" onload="${run('svg')}"><script>${run('svg')}</script></svg>`;
  for (const [content, contentType] of [
    [html, 'text/html'],
    [html, 'text/plain'],
    [html, 'image/png'],
    [html, 'video/mp4'],
    [svg, 'image/svg+xml'],
    [svg, 'image/png'],
    [run('script'), 'text/javascript'],
    [run('script'), 'text/plain'],
  ] as const) {
    const { links } = await drive.upload(as('ada'), room, content, { contentType });
    for (const link of [links.inline, links.download].filter(Boolean).map(drive.local)) {
      // A page that turns into a download is an error for Playwright.
      await page.goto(link, { waitUntil: 'commit' }).catch(() => {});
      await page.waitForTimeout(100);
      await page.goto(origin, { waitUntil: 'commit' });
      await page.evaluate(`
        for (const tag of ['iframe', 'img', 'embed', 'script', 'video']) {
          document.body.append(Object.assign(document.createElement(tag), { src: '${link}' }));
        }
        document.body.append(Object.assign(document.createElement('object'), { data: '${link}' }));
      `);
      await page.waitForTimeout(100);
    }
  }
  expect(beacons).toEqual([]);
});

test.runIf(browser)('the SDK uploads with progress, and the page shows the image', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  const { authorization } = await as('ada').headers();
  const name = 'zażółć 日本語.png';
  const result = (await page.evaluate(`(async () => {
    const { createDrive } = await import('/dist/drive.js');
    const drive = createDrive({
      baseUrl: '${drive.origin}',
      token: () => '${authorization.slice('Bearer '.length)}',
    });
    const image = Uint8Array.from(atob('${PNG}'), (c) => c.charCodeAt(0));
    const small = new File([image], '${name}', { type: 'image/png' });
    const { data } = await drive.uploadFile({ roomId: '${room}', file: small });
    const progress = [];
    const file = new File([new Uint8Array(20_000_000)], 'large.bin');
    const large = await drive.uploadFile({
      roomId: '${room}',
      file,
      onProgress: ({ sentBytes }) => progress.push(sentBytes),
    });
    const controller = new AbortController();
    const aborted = await drive
      .uploadFile({
        roomId: '${room}',
        file,
        signal: controller.signal,
        onProgress: () => controller.abort(new Error('stopped')),
      })
      .catch((error) => error.message);
    return { data, large: large.data, progress, aborted };
  })()`)) as {
    data: { name: string; links: { inline: string; download: string } };
    large: { sha256: string };
    progress: number[];
    aborted: string;
  };
  expect(result.data.name).toBe(name);
  expect(result.large.sha256).toBe(sha256(Buffer.alloc(20_000_000)));
  expect(result.progress.length).toBeGreaterThan(1);
  expect(result.progress.at(-1)).toBe(20_000_000);
  expect(result.aborted).toBe('stopped');
  // The aborted file is gone again, and with it the reserved space.
  const files = (await as('ada')('GET', `/v1/rooms/${room}/files`)).body.items;
  expect(files).toHaveLength(2);

  const width = await page.evaluate(`new Promise((resolve) => {
    const image = Object.assign(new Image(), { src: '${drive.local(result.data.links.inline)}' });
    image.onload = () => resolve(image.naturalWidth);
    image.onerror = () => resolve(0);
  })`);
  expect(width).toBe(1);

  const download = page.waitForEvent('download');
  await page.goto(drive.local(result.data.links.download)).catch(() => {});
  expect((await download).suggestedFilename()).toBe(name);
});

test.runIf(browser)('a chosen and a dropped directory arrive with their folders', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  const { authorization } = await as('ada').headers();
  const directory = await mkdtemp(join(tmpdir(), 'roomtree-'));
  const expected: Record<string, string> = {};
  try {
    // More files in one directory than a browser reads at once, which is 100.
    for (let index = 0; index < 120; index += 1) expected[`many/${index}.txt`] = `${index}`;
    // Chrome hides some of these in `getAsFileSystemHandle`, without an error.
    for (const name of ['#1?.txt', '12:30.png', 'x.lnk', '~a', 'b.', '100%25']) {
      expected[`zażółć 日本/a b/${name}`] = 'names';
    }
    expected['top.txt'] = 'top';
    for (const [path, content] of Object.entries({ ...expected, '.DS_Store': 'x' })) {
      await mkdir(dirname(join(directory, 'Photos', path)), { recursive: true });
      await writeFile(join(directory, 'Photos', path), content);
    }
    // The browser finds these, but cannot open them.
    await writeFile(join(directory, 'Photos', 'locked.txt'), 'secret', { mode: 0 });
    await mkdir(join(directory, 'Photos', 'locked'), { mode: 0 });
    await page.setContent(`
      <input type="file" webkitdirectory>
      <div style="width:300px;height:300px">drop here</div>
      <script type="module">
        import { createDrive, filesFromEvent } from '/dist/drive.js';
        const drive = createDrive({
          baseUrl: '${drive.origin}',
          token: () => '${authorization.slice('Bearer '.length)}',
        });
        window.results = {};
        const upload = async (event) => {
          event.preventDefault();
          const progress = [];
          const files = await filesFromEvent(event);
          const { data } = await drive.POST('/v1/rooms/{id}/folders', {
            params: { path: { id: '${room}' } },
            body: { name: event.type },
          });
          const result = await drive.uploadDirectory({
            roomId: '${room}',
            folderId: data.id,
            files,
            retryDelayMs: 1,
            onProgress: (now) => progress.push(now),
          });
          window.results[event.type] = {
            uploaded: result.uploaded.length,
            failed: result.failed.map(({ path }) => path),
            last: progress.at(-1),
          };
        };
        document.querySelector('input').addEventListener('change', upload);
        addEventListener('dragover', (event) => event.preventDefault());
        addEventListener('drop', upload);
        window.isReady = true;
      </script>`);
    await page.waitForFunction('window.isReady');
    await page.setInputFiles('input', join(directory, 'Photos'));
    await page.waitForFunction('window.results.change', undefined, { timeout: 20_000 });
    // Playwright has no drop of real files, but Chrome's own protocol does.
    const chrome = await page.context().newCDPSession(page);
    const data = { items: [], files: [join(directory, 'Photos')], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await chrome.send('Input.dispatchDragEvent', { type, x: 100, y: 150, data });
    }
    await page.waitForFunction('window.results.drop', undefined, { timeout: 20_000 });
  } finally {
    await chmod(join(directory, 'Photos', 'locked'), 0o700).catch(() => {});
    await rm(directory, { recursive: true });
  }

  const count = Object.keys(expected).length;
  const totalBytes = Object.values(expected).join('').length;
  const resultWith = (...failed: string[]) => ({
    uploaded: count,
    failed,
    last: {
      sentBytes: totalBytes,
      totalBytes: totalBytes + 'secret'.length,
      uploadedFiles: count,
      failedFiles: failed.length,
      totalFiles: count + failed.length,
    },
  });
  expect(await page.evaluate('window.results')).toEqual({
    // Without a word, the browser leaves a directory out of an input that it cannot read.
    change: resultWith('Photos/locked.txt'),
    drop: resultWith('Photos/locked', 'Photos/locked.txt'),
  });

  const folders = (await as('ada')('GET', `/v1/rooms/${room}/folders?limit=200`)).body.items as {
    id: string;
    parentId: string | null;
    name: string;
  }[];
  const pathOf = (id: string | null): string => {
    const folder = folders.find((one) => one.id === id);
    return folder ? `${pathOf(folder.parentId)}${folder.name}/` : '';
  };
  const { rows } = await drive.db.execute<{ folder_id: string; name: string; sha256: string }>(
    sql`select folder_id, name, sha256 from files where room_id = ${room}`,
  );
  const stored = rows.map((row) => [`${pathOf(row.folder_id)}${row.name}`, row.sha256]);
  expect(Object.fromEntries(stored)).toEqual(
    Object.fromEntries(
      ['change', 'drop'].flatMap((way) =>
        Object.entries(expected).map(([path, content]) => [
          `${way}/Photos/${path}`,
          sha256(content),
        ]),
      ),
    ),
  );
  expect(stored).toHaveLength(2 * count);
});
