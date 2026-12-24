// Live delivery on the example page: two people in two windows.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { asAda, message, open, openRoom, PAGE, room, tab, unique, write } from './browser.js';

const compose = (...command) => {
  const file = fileURLToPath(new URL('../compose.yaml', import.meta.url));
  execFileSync('docker', ['compose', '-f', file, ...command], { stdio: 'ignore' });
};
const state = (page) => page.locator('#live');
/** After a lost connection, the client waits for up to 30 seconds before it tries again. */
const isLive = (page) =>
  state(page).getByText('Live', { exact: true }).waitFor({ timeout: 60_000 });
/** Nothing on the page asks for messages or counts any more, so what arrives is live. */
const noLists = (page) =>
  page.route(/\/v1\/(rooms\/[^/]+\/messages\?|unread)/, (one) => one.abort());

test('messages, edits, deletions and unread counts arrive without asking', async () => {
  const [ada, ben] = [await open('Ada'), await open('Ben')];
  await openRoom(ada, 'Management');
  await write(ada, unique('Old'));
  // Ben reads this, and what other tests have left there.
  const roomId = await room(ben, 'Management').getAttribute('data-room-id');
  const isRead = ben.waitForResponse(`**/v1/rooms/${roomId}/read`);
  await openRoom(ben, 'Management');
  await isRead;
  await openRoom(ben, 'General');
  await Promise.all([isLive(ada), isLive(ben)]);
  await ben.getByRole('button', { name: 'Management, private', exact: true }).waitFor();
  const before = unique('Before');
  await write(ada, before);
  await room(ben, 'Management, private, 1 unread').waitFor();
  await openRoom(ben, 'Management');
  await message(ben, before).waitFor();
  await Promise.all([noLists(ada), noLists(ben)]);

  const text = unique('Frist');
  await write(ada, text);
  await message(ben, text).getByText('Ada').waitFor();
  const corrected = text.replace('Frist', 'First');
  await message(ada, text).getByRole('button', { name: 'Edit' }).click();
  await ada.getByRole('textbox', { name: 'Edit your message' }).fill(corrected);
  await ada.getByRole('button', { name: 'Save', exact: true }).last().click();
  await message(ben, corrected).getByText('edited').waitFor();
  expect(await message(ben, text).count()).toBe(0);
  // Only the author can change it.
  expect(await message(ben, corrected).getByRole('button', { name: 'Edit' }).count()).toBe(0);

  const deleted = await ben.getByRole('log').getByText('Deleted').count();
  await message(ada, corrected).getByRole('button', { name: 'Delete' }).click();
  await message(ada, corrected).getByRole('button', { name: 'Delete for everyone?' }).click();
  await message(ben, corrected).waitFor({ state: 'detached' });
  await expect.poll(() => ben.getByRole('log').getByText('Deleted').count()).toBe(deleted + 1);

  await tab(ben, 'Drive').click();
  await write(ada, unique('Count'));
  await room(ben, 'Management, private, 1 unread').waitFor();
});

test('cancelling an edit changes nothing', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  const text = unique('Unchanged');
  await write(page, text);
  await message(page, text).getByRole('button', { name: 'Edit' }).click();
  const input = page.getByRole('textbox', { name: 'Edit your message' });
  expect(await input.inputValue()).toBe(text);
  await page.getByRole('button', { name: 'Cancel' }).first().click();
  const usual = page.getByRole('textbox', { name: 'Message to General' });
  expect(await usual.inputValue()).toBe('');
  await write(page, unique('Next'));
  await message(page, text).waitFor();
});

test('a lost connection is visible, and nothing is missing afterwards', async () => {
  const [ada, ben] = [await open('Ada'), await open('Ben')];
  await openRoom(ada, 'General');
  await openRoom(ben, 'General');
  const text = unique('Before the restart');
  await write(ada, text);
  await message(ben, text).waitFor();
  try {
    compose('stop', 'chat');
    await state(ben).getByText('The connection is lost').waitFor();
    // What was there can still be read.
    await message(ben, text).waitFor();
  } finally {
    compose('start', 'chat');
  }
  // Ben is still away when this is written.
  await ben.context().setOffline(true);
  await isLive(ada);
  const missed = unique('While Ben is away');
  await write(ada, missed);
  await message(ada, text).getByRole('button', { name: 'Edit' }).click();
  await ada.getByRole('textbox', { name: 'Edit your message' }).fill(`${text}, changed`);
  await ada.getByRole('button', { name: 'Save', exact: true }).last().click();
  await message(ada, `${text}, changed`).waitFor();
  await ben.context().setOffline(false);
  await isLive(ben);
  await message(ben, missed).waitFor();
  await message(ben, `${text}, changed`).waitFor();
});

test('a room disappears when access is lost, with everything in it', async () => {
  const { items } = await asAda('GET', '/rooms');
  const body = {
    name: unique('Secret'),
    isPrivate: true,
    members: [{ userId: 'Ben', role: 'member' }],
  };
  const secret = await asAda('POST', `/rooms/${items[0].id}/children`, body);
  try {
    const ben = await open('Ben');
    await openRoom(ben, body.name);
    const text = unique('Only for us');
    await asAda('POST', `/rooms/${secret.id}/messages`, { text });
    await message(ben, text).waitFor();
    // Ben changes a message, and then starts another task next to the first one.
    const mine = unique('Also only for us');
    await write(ben, mine);
    await message(ben, mine).getByRole('button', { name: 'Edit' }).click();
    await tab(ben, 'Tasks').click();
    await ben.getByLabel('Show').selectOption('room');
    const task = unique('Secret task');
    const dialog = ben.getByRole('dialog');
    const openForm = async () => {
      await ben.getByRole('button', { name: 'New task' }).click();
      await dialog.getByLabel('Title').fill(task);
    };
    await openForm();
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await ben.getByRole('list', { name: 'Tasks' }).getByText(task).waitFor();
    await openForm();
    await asAda('DELETE', `/rooms/${secret.id}/members/Ben`);
    await asAda('POST', `/rooms/${secret.id}/messages`, { text: unique('Not for Ben') });
    await ben.getByText('is not available any more').waitFor();
    expect(await dialog.count()).toBe(0);
    expect(await ben.locator('#tasks').textContent()).toBe('');
    // There is no room for a new one.
    await ben.getByRole('button', { name: 'New task' }).click();
    expect(await dialog.count()).toBe(0);
    await tab(ben, 'Chat').click();
    expect(await ben.locator('#messages').textContent()).toBe('');
    expect(await ben.locator('#text').inputValue()).toBe('');
    expect(await room(ben, body.name).count()).toBe(0);
    expect(await ben.getByRole('heading', { level: 2, name: body.name }).count()).toBe(0);
    await openRoom(ben, 'General');
    await write(ben, unique('Elsewhere'));
  } finally {
    await asAda('DELETE', `/rooms/${secret.id}`);
  }
});

test('it goes on after the server of the page has a new key', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await isLive(page);
  let tokens = 0;
  page.on('request', (one) => {
    if (one.url().startsWith(`${PAGE}token`)) tokens += 1;
  });
  compose('restart', 'backend');
  // Services know the new key from the first token that uses it.
  await expect
    .poll(async () => (await fetch(PAGE).catch(() => ({}))).ok, { timeout: 20_000 })
    .toBe(true);
  const isLost = state(page).getByText('The connection is lost').waitFor();
  compose('restart', 'chat');
  await isLost;
  await isLive(page);
  expect(tokens).toBeGreaterThan(0);
  await write(page, unique('With a new key'));
});
