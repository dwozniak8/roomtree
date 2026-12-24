import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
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
