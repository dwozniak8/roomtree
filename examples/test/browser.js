// What the tests of the example page share. Each file with tests has a browser of its own.
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect } from 'vitest';

export const PAGE = 'http://localhost:3710/';
// Nothing on the page takes this long, unless the computer is busy.
export const TIMEOUT = 20_000;

let browser;
/** Errors in the console, and requests that leave this computer. It must stay empty. */
export const problems = [];

beforeAll(async () => {
  // Uses the Chrome that is installed, as on the runners of GitHub, instead of downloading one.
  browser = await chromium.launch({ channel: 'chrome' });
});
afterAll(() => browser?.close());
afterEach(() => expect(problems.splice(0)).toEqual([]));

/** Opens the page in a window of its own, as one of the four people. */
export async function open(name, { prepare, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...options });
  context.setDefaultTimeout(TIMEOUT);
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('console', (message) => {
    // Chrome logs every request that fails, also those that the page expects and explains.
    const isExpected = /status of (401|403|503)|net::ERR_|WebSocket connection/.test(
      message.text(),
    );
    if (message.type() === 'error' && !isExpected) problems.push(message.text());
  });
  page.on('request', (request) => {
    const { protocol, hostname } = new URL(request.url());
    if (protocol.startsWith('http') && hostname !== 'localhost') problems.push(request.url());
  });
  await prepare?.(page);
  await page.goto(PAGE);
  if (name) await become(page, name);
  return page;
}

export async function become(page, name) {
  await page.getByRole('radio', { name }).check({ force: true });
  await page.locator('#token-claims', { hasText: `"name": "${name}"` }).waitFor();
}
export const room = (page, name) => page.getByRole('button', { name: new RegExp(`^${name}`) });
export const tab = (page, name) => page.getByRole('tab', { name });
export const message = (page, text) =>
  page.getByRole('log').getByRole('listitem').filter({ hasText: text });
export const unique = (text) => `${text} ${Math.random().toString(36).slice(2)}`;

export async function openRoom(page, name) {
  await room(page, name).click();
  await page.getByRole('heading', { level: 2, name }).waitFor();
}
export async function write(page, text) {
  await page.getByRole('textbox', { name: /^Message/ }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await message(page, text).waitFor();
}

export const isShown = async (item) => {
  await item.locator('img').waitFor();
  await expect
    .poll(() => item.locator('img').evaluate((image) => image.naturalWidth), { timeout: TIMEOUT })
    .toBeGreaterThan(100);
};

/** Calls chat as Ada, without the page. */
export async function asAda(method, path, body) {
  const token = await (await fetch(`${PAGE}token?user=Ada&room=acme&role=admin`)).text();
  const response = await fetch(`http://localhost:3701/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body && { 'content-type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  return response.status === 204 ? undefined : response.json();
}
