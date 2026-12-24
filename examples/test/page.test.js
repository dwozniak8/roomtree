// Plays the story of the example page in a browser. Start the example first:
//   docker compose -f examples/compose.yaml up --build --wait
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';

const PAGE = 'http://localhost:3710/';
const TIMEOUT = 10_000;

let browser;
/** Errors in the console, and requests that leave this computer. Both must stay empty. */
const problems = [];

beforeAll(async () => {
  // Uses the Chrome that is installed, as on the runners of GitHub, instead of downloading one.
  browser = await chromium.launch({ channel: 'chrome' });
});
afterAll(() => browser?.close());
afterEach(() => expect(problems.splice(0)).toEqual([]));

/** Opens the page in a window of its own, as one of the four people. */
async function open(name, { prepare, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...options });
  context.setDefaultTimeout(TIMEOUT);
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('console', (message) => {
    // Chrome logs every refused request, also those that the page expects and explains.
    const isExpected = message.text().includes('status of 403');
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

async function become(page, name) {
  await page.getByRole('radio', { name }).check({ force: true });
  await page.getByText(`"name": "${name}"`).waitFor();
}
const room = (page, name) => page.getByRole('button', { name: new RegExp(`^${name}`) });
const tab = (page, name) => page.getByRole('tab', { name });
const message = (page, text) =>
  page.getByRole('log').getByRole('listitem').filter({ hasText: text });
const unique = (text) => `${text} ${Math.random().toString(36).slice(2)}`;

async function openRoom(page, name) {
  await room(page, name).click();
  await page.getByRole('heading', { level: 2, name }).waitFor();
}
async function write(page, text) {
  await page.getByRole('textbox', { name: /^Message/ }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await message(page, text).waitFor();
}

test('the token and the rooms of each person are visible', async () => {
  const page = await open('Ada');
  await room(page, 'General').waitFor();
  await room(page, 'Management').waitFor();
  const token = page.getByRole('region', { name: 'Your server' });
  expect(await token.innerText()).toContain('GET /token?user=Ada&room=acme&role=admin');
  expect(await token.innerText()).toContain('"roomId": "acme"');

  await become(page, 'Cleo');
  await room(page, 'General').waitFor();
  expect(await room(page, 'Management').count()).toBe(0);

  await become(page, 'Dan');
  await room(page, 'globex').waitFor();
  expect(await room(page, 'General').count()).toBe(0);
});

test('people write to each other, and unread messages are counted', async () => {
  const [ada, ben] = [await open('Ada'), await open('Ben')];
  await openRoom(ada, 'Management');
  await openRoom(ben, 'General');
  const [first, second, answer] = ['First', 'Second', 'Answer'].map(unique);
  await write(ada, first);
  await write(ada, second);
  await room(ben, 'Management, private, 2 unread').waitFor();
  await openRoom(ben, 'Management');
  await message(ben, first).getByText('Ada').waitFor();
  await ben.getByRole('button', { name: 'Management, private', exact: true }).waitFor();
  await write(ben, answer);
  // Ada does nothing: her page asks for news.
  await message(ada, answer).getByText('Ben').waitFor();
  // The request is shown next to the action.
  const request = ben.getByRole('group').filter({ hasText: /POST \/v1\/rooms\/.*\/messages/ });
  await request.locator('summary').click();
  expect(await request.innerText()).toContain(`"text": "${answer}"`);
  expect(await request.innerText()).toContain('201');
});

test('a file from Drive goes to the chat, and gives nobody access', async () => {
  const ada = await open('Ada');
  await openRoom(ada, 'Management');
  await tab(ada, 'Drive').click();
  const files = ada.getByRole('list', { name: 'Files' }).getByRole('listitem');
  await ada.getByRole('button', { name: 'Save our example files' }).click();
  await ada.getByText('Saved in Management').waitFor();
  const image = files.filter({ hasText: 'office-plan.png' }).first();
  const document = files.filter({ hasText: 'budget.csv' }).first();
  await isShown(image);
  const downloading = ada.waitForEvent('download');
  await document.getByRole('link', { name: /budget\.csv/ }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('budget.csv');
  const original = new URL('../backend/page/files/budget.csv', import.meta.url);
  expect(await readFile(await download.path(), 'utf8')).toBe(await readFile(original, 'utf8'));

  for (const file of [image, document]) {
    await file.getByLabel('Send to').selectOption({ label: 'General' });
    await file.getByRole('button', { name: 'Send to chat' }).click();
    await file.getByText('Sent to General').waitFor();
  }
  await document.getByRole('button', { name: 'Show in chat' }).click();
  await ada.getByRole('heading', { level: 2, name: 'General' }).waitFor();
  const last = (page, n) => page.getByRole('log').getByRole('listitem').nth(n);
  await isShown(last(ada, -2));
  await last(ada, -1)
    .getByRole('link', { name: /budget\.csv/ })
    .waitFor();

  await become(ada, 'Ben');
  await openRoom(ada, 'General');
  await isShown(last(ada, -2));

  await become(ada, 'Cleo');
  await openRoom(ada, 'General');
  await last(ada, -1).getByText('Unavailable').waitFor();
  await last(ada, -2).getByText('Unavailable').waitFor();
  expect(await ada.getByRole('log').innerText()).not.toContain('budget.csv');
});

const isShown = async (item) => {
  await item.locator('img').waitFor();
  await expect
    .poll(() => item.locator('img').evaluate((image) => image.naturalWidth), { timeout: TIMEOUT })
    .toBeGreaterThan(100);
};

test('visitors cannot add files of their own', async () => {
  const page = await open('Ada');
  for (const name of ['Chat', 'Drive']) {
    await tab(page, name).click();
    expect(await page.locator('input[type=file], [contenteditable]').count()).toBe(0);
    const isTaken = await page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['x'], 'mine.txt'));
      return ['dragover', 'drop', 'paste'].map((type) => {
        const options = { bubbles: true, cancelable: true };
        const event =
          type === 'paste'
            ? new ClipboardEvent(type, { ...options, clipboardData: dataTransfer })
            : new DragEvent(type, { ...options, dataTransfer });
        document.querySelector('[role=tabpanel]:not([hidden])').dispatchEvent(event);
        return event.defaultPrevented;
      });
    });
    expect(isTaken).toEqual([false, false, false]);
  }
});

test('text of other people is never read as HTML', async () => {
  const page = await open('Dan');
  const attack = unique('<img src=x onerror="document.title=1"><script>document.title=2</script>');
  await page.getByRole('textbox', { name: 'Name' }).fill(`<b>${unique('Eve')}</b>`);
  await page.getByRole('textbox', { name: 'Room' }).fill('<i>initech</i>');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await room(page, '<i>initech</i>').waitFor();
  await write(page, attack);
  await message(page, attack).getByText('<b>Eve').waitFor();
  expect(await page.locator('main img, main i, [role=log] b, main script').count()).toBe(0);
  expect(await page.title()).toMatch(/Roomtree/);
  // The choice is still there after loading the page again.
  await page.reload();
  await page.getByRole('radio', { name: '<b>Eve' }).waitFor({ state: 'attached' });
});

test('a choice made while the rooms are prepared is kept', async () => {
  let finish;
  const isFinished = new Promise((resolve) => {
    finish = resolve;
  });
  // While Ada is on the screen, only the preparation needs a token for Cleo.
  const prepare = (page) =>
    page.route('**/token?user=Cleo*', (route) => isFinished.then(() => route.continue()));
  const page = await open('', { prepare });
  await page.getByRole('radio', { name: 'Ben' }).check({ force: true });
  await page.getByLabel('Role').selectOption('viewer');
  await page.waitForTimeout(500);
  expect(await room(page, 'acme').count()).toBe(0);
  finish();
  await room(page, 'Management').waitFor();
  expect(await page.getByLabel('Role').inputValue()).toBe('viewer');
});

test('a refused action is explained', async () => {
  const page = await open('Ben');
  await page.getByLabel('Role').selectOption('viewer');
  await page.getByRole('textbox', { name: 'Name' }).fill('Vera');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await openRoom(page, 'General');
  await page.getByRole('textbox', { name: /^Message/ }).fill('May I?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('(insufficient_role)').waitFor();
  // Nothing that was typed is lost.
  expect(await page.getByRole('textbox', { name: /^Message/ }).inputValue()).toBe('May I?');
});

test('the page works on a phone and with a keyboard', async () => {
  const page = await open('Ada', { viewport: { width: 390, height: 800 } });
  await openRoom(page, 'General');
  await tab(page, 'Chat').focus();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('button', { name: 'Save our example files' }).waitFor();
  expect(await tab(page, 'Drive').getAttribute('aria-selected')).toBe('true');
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('textbox', { name: /^Message/ }).focus();
  const text = unique('Typed');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await message(page, text).waitFor();
  for (const name of ['Chat', 'Drive']) {
    await tab(page, name).click();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(390);
  }
});
