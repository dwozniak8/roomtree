// What the example page does when something fails or answers late. It stops and starts services.
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { isShown, message, open, openRoom, PAGE, room, tab, unique, write } from './browser.js';

const compose = (...command) => {
  const file = fileURLToPath(new URL('../compose.yaml', import.meta.url));
  execFileSync('docker', ['compose', '-f', file, ...command], { stdio: 'ignore' });
};

/** Calls chat as Ada, without the page. */
async function asAda(method, path, body) {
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

test('chat works while drive is stopped, and the files come later', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await tab(page, 'Drive').click();
  await page.getByRole('button', { name: 'Save our example files' }).click();
  await page.getByText('Saved in General').waitFor();
  const files = page.getByRole('list', { name: 'Files' }).getByRole('listitem');
  const image = files.filter({ hasText: 'office-plan.png' }).first();
  await image.getByRole('button', { name: 'Send to chat' }).click();
  await image.getByText('Sent to').waitFor();
  const text = unique('After the file');
  await tab(page, 'Chat').click();
  await write(page, text);
  const last = page.getByRole('log').getByRole('listitem').nth(-2);
  try {
    compose('stop', 'drive');
    await page.reload();
    await message(page, text).waitFor();
    await last.getByText('Not loaded yet').waitFor();
    const during = unique('During');
    await write(page, during);
    compose('start', 'drive');
    await isShown(page.getByRole('log').getByRole('listitem').nth(-3));
  } finally {
    compose('start', 'drive');
  }
});

test('chat works while the mail server is stopped, and the mail comes later', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await tab(page, 'Mail').click();
  const letter = page.getByRole('button', { name: /Order 1042/ });
  await letter.waitFor();
  try {
    compose('stop', 'mail-server');
    await page.reload();
    await tab(page, 'Mail').click();
    await page.getByText('(mail_server_unavailable)').waitFor({ timeout: 40_000 });
    await tab(page, 'Chat').click();
    await write(page, unique('Without mail'));
  } finally {
    compose('start', 'mail-server');
  }
  await tab(page, 'Mail').click();
  await letter.waitFor({ timeout: 40_000 });
});

test('messages are visible without the list of members', async () => {
  const text = unique('No names');
  const page = await open('Ada');
  await openRoom(page, 'General');
  await write(page, text);
  await page.route('**/members?*', (route) => route.abort());
  await page.reload();
  await message(page, text).waitFor();
});

test('a page that was opened while chat is stopped recovers', async () => {
  let page;
  try {
    compose('stop', 'chat');
    page = await open('');
    await page.getByText('No connection').waitFor();
    expect(await room(page, 'General').count()).toBe(0);
  } finally {
    compose('start', 'chat');
  }
  await room(page, 'General').waitFor();
  await page.getByText('No connection').waitFor({ state: 'detached' });
});

test('a refused token is replaced once', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  let tokens = 0;
  await page.route('**/token?*', (route) => {
    tokens += 1;
    return route.continue();
  });
  let refusals = 0;
  const refuse = (times) =>
    page.route('**/v1/rooms/*/messages', (route) => {
      if (route.request().method() !== 'POST' || refusals === times) return route.fallback();
      refusals += 1;
      return route.fulfill({
        status: 401,
        contentType: 'application/problem+json',
        headers: { 'access-control-allow-origin': PAGE.slice(0, -1) },
        body: JSON.stringify({ title: 'The user token is not valid', code: 'invalid_token' }),
      });
    });
  await refuse(1);
  const used = new Set();
  page.on('request', (one) => {
    if (one.method() === 'POST') used.add(one.headers().authorization);
  });
  await write(page, unique('Again'));
  expect([refusals, tokens, used.size]).toEqual([1, 1, 2]);

  // It does not go on forever.
  await page.unroute('**/v1/rooms/*/messages');
  await refuse(100);
  await page.getByRole('textbox', { name: /^Message/ }).fill('Never');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('(invalid_token)').waitFor();
  expect([refusals, tokens]).toEqual([3, 2]);
});

test('the token and the links are renewed before they expire', async () => {
  const page = await open('Ada', { prepare: (one) => one.clock.install() });
  await openRoom(page, 'General');
  await tab(page, 'Drive').click();
  await page.getByRole('button', { name: 'Save our example files' }).click();
  await page.getByText('Saved in General').waitFor();
  const files = page.getByRole('list', { name: 'Files' }).getByRole('listitem');
  const image = files.filter({ hasText: 'office-plan.png' }).first();
  await image.getByRole('button', { name: 'Send to chat' }).click();
  await image.getByRole('button', { name: 'Show in chat' }).click();
  const shown = page.getByRole('log').locator('img').last();
  await shown.waitFor();
  const link = await shown.getAttribute('src');

  const renewed = page.waitForRequest(/\/token\?user=Ada/);
  await page.clock.fastForward('14:30');
  await renewed;
  expect(await shown.getAttribute('src')).toBe(link);

  await page.clock.fastForward('45:00');
  await expect.poll(() => shown.getAttribute('src'), { timeout: 10_000 }).not.toBe(link);
});

test('a late answer does not appear in another room', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  const text = unique('Late');
  await write(page, text);
  let answer;
  const isAnswered = new Promise((resolve) => {
    answer = resolve;
  });
  await openRoom(page, 'Management');
  const { items } = await asAda('GET', '/rooms');
  const rooms = await asAda('GET', `/rooms/${items[0].id}/children?limit=200`);
  const general = rooms.items.find(({ metadata }) => metadata.example === 'General');
  await page.route(`**/rooms/${general.id}/messages`, (route) =>
    isAnswered.then(() => route.continue()),
  );
  await openRoom(page, 'General');
  await openRoom(page, 'Management');
  const answered = page.waitForResponse(`**/rooms/${general.id}/messages`);
  answer();
  await answered;
  await page.waitForTimeout(300);
  expect(await message(page, text).count()).toBe(0);
});

test('of two rooms with the same purpose, everyone uses the older one', async () => {
  // Two browsers that open the page together for the first time create them.
  const page = await open('Ada');
  await room(page, 'General').waitFor();
  const { items } = await asAda('GET', '/rooms');
  const metadata = { example: 'General' };
  const members = [{ userId: 'Ben', role: 'member' }];
  const body = { name: 'General', metadata, members };
  const copy = await asAda('POST', `/rooms/${items[0].id}/children`, body);
  try {
    const text = unique('Same room');
    await page.reload();
    await room(page, 'General').waitFor();
    expect(await room(page, 'General').count()).toBe(1);
    await write(page, text);
    const ben = await open('Ben');
    await openRoom(ben, 'General');
    await message(ben, text).waitFor();
    const { items: wrong } = await asAda('GET', `/rooms/${copy.id}/messages`);
    expect(wrong).toEqual([]);
  } finally {
    await asAda('DELETE', `/rooms/${copy.id}`);
  }
});

test('the server answers only for this computer', async () => {
  const ask = (path, host) =>
    new Promise((resolve, reject) => {
      const options = { host: '127.0.0.1', port: 3710, path, headers: { host } };
      request(options, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on('error', reject)
        .end();
    });
  const token = '/token?user=ada&room=acme';
  for (const path of ['/', token]) {
    expect(await ask(path, 'localhost:3710')).toBe(200);
    expect(await ask(path, '127.0.0.1:3710')).toBe(200);
    // A website can make its own name point to this computer.
    for (const host of ['evil.example:3710', 'localhost.evil.example:3710', 'localhost']) {
      expect(await ask(path, host)).toBe(421);
    }
  }
  // The services load the public keys under the name of the container.
  expect(await ask('/.well-known/jwks.json', 'backend:3710')).toBe(200);
});
