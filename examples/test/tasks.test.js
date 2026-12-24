// The Tasks tab of the example page: from a message, a file or an email to a task, and back.
import { expect, test } from 'vitest';
import { become, isShown, message, open, openRoom, PAGE, tab, unique, write } from './browser.js';

const list = (page) => page.getByRole('list', { name: 'Tasks' });
const task = (page, title) => list(page).locator('> li').filter({ hasText: title });
const dialog = (page) => page.getByRole('dialog');
const add = (page) => dialog(page).getByRole('button', { name: 'Add', exact: true });
const status = (page) => page.locator('#task-status');

/** Shows the tasks of the open room or, with `mine`, of the person. */
async function show(page, scope, state = 'todo') {
  await tab(page, 'Tasks').click();
  await page.getByLabel('Show').selectOption(scope);
  await page.getByLabel('State').selectOption(state);
}

/** Creates a task without anything attached. */
async function create(page, title, person) {
  await page.getByRole('button', { name: 'New task' }).click();
  await dialog(page).getByLabel('Title').fill(title);
  if (person) await dialog(page).getByLabel('Assigned to').selectOption({ label: person });
  await add(page).click();
  await dialog(page).getByText('Added to').waitFor();
  await dialog(page).getByRole('button', { name: 'Close' }).click();
}

test('a message becomes a task, and the task opens the message', async () => {
  const [ada, ben] = [await open('Ada'), await open('Ben')];
  await openRoom(ada, 'Management');
  const text = unique('Nora needs a new invoice');
  await write(ada, text);
  await message(ada, text).getByRole('button', { name: 'Add to task' }).click();
  expect(await dialog(ada).getByLabel('Title').inputValue()).toBe(text);
  const title = unique('Send the invoice');
  await dialog(ada).getByLabel('Title').fill(title);
  await dialog(ada).getByLabel('Assigned to').selectOption({ label: 'Ben' });
  await add(ada).click();
  await dialog(ada).getByText(`Added to “${title}”`).waitFor();
  await ada.keyboard.press('Escape');
  await message(ada, text).getByText(`To do ${title}`).waitFor();
  const button = message(ada, text).getByRole('button', { name: 'Add to task' });
  await expect.poll(() => button.evaluate((one) => one === document.activeElement)).toBe(true);

  // Ben is in another room, and finds it in his own list.
  await openRoom(ben, 'General');
  await show(ben, 'mine');
  await task(ben, title).getByText('In Management', { exact: true }).waitFor();
  await task(ben, title).getByText(text).waitFor();
  await task(ben, title).getByRole('button', { name: 'Show in Management' }).click();
  await ben.getByRole('heading', { level: 2, name: 'Management' }).waitFor();
  const shown = message(ben, text);
  await expect.poll(() => shown.evaluate((one) => one === document.activeElement)).toBe(true);

  await tab(ben, 'Tasks').click();
  await task(ben, title).getByRole('checkbox', { name: title }).click();
  await status(ben).getByText(`Finished: ${title}`).waitFor();
  await expect.poll(() => task(ben, title).count()).toBe(0);
  await show(ben, 'mine', 'done');
  await task(ben, title).waitFor();
  // Ada does nothing: her page asks for news.
  await message(ada, text).getByText(`Done ${title}`).waitFor();
});

test('a file and an email are attached, and others see only what they may', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await tab(page, 'Tasks').click();
  const title = unique('Prepare the desks');
  await create(page, title, 'Cleo');

  await tab(page, 'Drive').click();
  await page.getByRole('button', { name: 'Save our example files' }).click();
  await page.getByText('Saved in General').waitFor();
  const files = page.getByRole('list', { name: 'Files' }).getByRole('listitem');
  const image = files.filter({ hasText: 'office-plan.png' }).first();
  await image.getByRole('button', { name: 'Add to task' }).click();
  await dialog(page)
    .getByRole('combobox', { name: 'Task', exact: true })
    .selectOption({ label: title });
  expect(await dialog(page).getByLabel('Title').isVisible()).toBe(false);
  await add(page).click();
  await dialog(page).getByText(`Added to “${title}”`).waitFor();
  await dialog(page).getByRole('button', { name: 'Close' }).click();

  await tab(page, 'Mail').click();
  await page.getByRole('button', { name: /Your offer/ }).click();
  await page.getByRole('article').getByRole('button', { name: 'Add to task' }).click();
  // The subject of a private email is not suggested to the room.
  expect(await dialog(page).getByLabel('Title').inputValue()).toBe('');
  await dialog(page)
    .getByRole('combobox', { name: 'Task', exact: true })
    .selectOption({ label: title });
  await add(page).click();
  await dialog(page).getByRole('button', { name: 'Show in Tasks' }).click();
  await isShown(task(page, title));
  await task(page, title).getByText('Your offer').waitFor();

  await become(page, 'Cleo');
  await show(page, 'mine');
  await isShown(task(page, title));
  await task(page, title).getByText('It was deleted, or Cleo has no access to it.').waitFor();
  expect(await list(page).innerText()).not.toContain('offer');

  await become(page, 'Ada');
  await openRoom(page, 'General');
  await show(page, 'room');
  await task(page, title).getByRole('button', { name: 'Open email' }).click();
  await page.getByRole('article').getByText('I will answer by Friday').waitFor();
  await tab(page, 'Tasks').click();
  await task(page, title).getByRole('button', { name: 'Detach office-plan.png' }).click();
  await status(page).getByText('Detached from').waitFor();
  await expect.poll(() => task(page, title).locator('img').count()).toBe(0);
});

/** Requests as Ada, without the page. The page has to be open, because it creates the rooms. */
async function asAda() {
  const token = await (await fetch(`${PAGE}token?user=Ada&room=acme&role=admin`)).text();
  const api = async (port, path, body, method = body ? 'POST' : 'GET') => {
    const headers = { authorization: `Bearer ${token}` };
    if (body) headers['content-type'] = 'application/json';
    const url = `http://localhost:${port}/v1${path}`;
    const response = await fetch(url, { headers, method, body: body && JSON.stringify(body) });
    expect(response.ok, `${method} ${path}`).toBe(true);
    return response.status === 204 ? undefined : response.json();
  };
  const { items: rooms } = await api(3701, '/rooms');
  const { items } = await api(3701, `/rooms/${rooms[0].id}/children`);
  return { api, roomId: items.find((one) => one.name === 'General').id };
}

test('a page of large tasks is short, and says how short', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  const { api, roomId } = await asAda();
  const text = unique('Many large tasks');
  const { id } = await api(3701, `/rooms/${roomId}/messages`, { text });
  const attached = { type: 'chat.message', id };
  const create = (title, body = {}) => api(3704, `/rooms/${roomId}/tasks`, { title, ...body });
  const first = unique('The oldest');
  const tasks = [await create(first, { attachments: [attached] })];
  try {
    // JSON needs six bytes for each of these characters. Five such tasks fill a page.
    const long = '\u0001';
    const things = Array.from({ length: 99 }, (_, n) => ({
      type: 'acme.order',
      id: `${n}${long.repeat(240)}`,
    }));
    for (let n = 0; n < 8; n += 1) {
      const attachments = [attached, ...things];
      tasks.push(await create(`Large ${n}`, { description: long.repeat(10_000), attachments }));
    }
    // It comes last, on the second page.
    await message(page, text).getByText(`To do ${first}`).waitFor();
    await show(page, 'room');
    await task(page, 'Large 7').waitFor();
    const count = await list(page).locator('> li').count();
    expect(count).toBeLessThan(8);
    await page.getByText(`These are the first ${count}.`, { exact: true }).waitFor();
  } finally {
    // Otherwise they would hide the tasks of other tests.
    for (const one of tasks) await api(3704, `/tasks/${one.id}`, undefined, 'DELETE');
  }
});

test('an ID of the wrong format hides nothing else', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await tab(page, 'Drive').click();
  await page.getByRole('button', { name: 'Save our example files' }).click();
  await page.getByText('Saved in General').waitFor();

  const { api, roomId } = await asAda();
  const files = (await api(3702, `/rooms/${roomId}/files`)).items;
  const image = files.find((file) => file.name === 'office-plan.png');
  const title = unique('Strange things');
  // Everyone in the room can attach these. Each would be more IDs than a request can have.
  const attachments = ['chat.message', 'drive.file', 'mail.message'].map((type) => ({
    type,
    id: '1,'.repeat(120),
  }));
  attachments.push({ type: 'drive.file', id: image.id });
  await api(3704, `/rooms/${roomId}/tasks`, { title, attachments });
  await api(3701, `/rooms/${roomId}/messages`, { text: title, attachments });

  await show(page, 'room');
  await isShown(task(page, title));
  await expect.poll(() => task(page, title).getByText('Unavailable').count()).toBe(3);
  await tab(page, 'Chat').click();
  await isShown(message(page, title));
});

test('an email opens from a task after it was moved', async () => {
  const page = await open('Ada');
  await openRoom(page, 'Management');
  await tab(page, 'Mail').click();
  await page.getByRole('button', { name: 'Write from ada@example.test' }).click();
  const subject = unique('Moving');
  const form = page.getByRole('form', { name: /message/i });
  await form.getByLabel('To').fill('ada@example.test');
  await form.getByLabel('Subject').fill(subject);
  await form.getByLabel('Text').fill('Still here');
  await form.getByRole('button', { name: 'Send' }).click();
  const article = page.getByRole('article');
  await page.getByRole('button', { name: subject }).click();
  await article.getByRole('button', { name: 'Add to task' }).click();
  const title = unique('Follow the email');
  await dialog(page).getByLabel('Title').fill(title);
  await add(page).click();
  await dialog(page).getByRole('button', { name: 'Close' }).click();
  await article.getByLabel('Move to').selectOption('Junk');
  await article.getByRole('button', { name: 'Move', exact: true }).click();
  await article.waitFor({ state: 'hidden' });
  await show(page, 'room');
  await task(page, title).getByRole('button', { name: 'Open email' }).click();
  await article.getByText('Still here').waitFor();
});

test('a task is assigned, opened again and deleted', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await show(page, 'room');
  const title = unique('Water the plants');
  await create(page, title);
  const person = task(page, title).getByLabel('Assigned to');
  await person.selectOption({ label: 'Cleo' });
  await status(page).getByText(`Cleo: ${title}`).waitFor();
  await page.waitForTimeout(3_500);
  expect(await person.evaluate((one) => one.selectedOptions[0].textContent)).toBe('Cleo');
  await task(page, title).getByRole('checkbox').click();
  await status(page).getByText('Finished').waitFor();
  await show(page, 'room', 'done');
  await task(page, title).getByRole('checkbox').click();
  await status(page).getByText('Opened again').waitFor();
  await show(page, 'room');
  page.once('dialog', (one) => one.dismiss());
  await task(page, title).getByRole('button', { name: 'Delete' }).click();
  await task(page, title).waitFor();
  page.once('dialog', (one) => one.accept());
  await task(page, title).getByRole('button', { name: 'Delete' }).click();
  await status(page).getByText('Deleted').waitFor();
  await expect.poll(() => task(page, title).count()).toBe(0);
});

test('a viewer reads the tasks, and is told why nothing changes', async () => {
  const ada = await open('Ada');
  await openRoom(ada, 'General');
  await show(ada, 'room');
  const title = unique('Only for members');
  await create(ada, title);
  const page = await open('Ben');
  await page.getByLabel('Role').selectOption('viewer');
  await page.getByRole('textbox', { name: 'Name' }).fill('Vera');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await openRoom(page, 'General');
  await show(page, 'room');
  await task(page, title).getByRole('checkbox').click();
  await status(page).getByText('(insufficient_role)').waitFor();
  expect(await task(page, title).getByRole('checkbox').isChecked()).toBe(false);
  expect(await task(page, title).getByRole('button', { name: 'Delete' }).count()).toBe(0);
  await task(page, title).getByLabel('Assigned to').selectOption({ label: 'Ada' });
  await expect.poll(() => task(page, title).getByLabel('Assigned to').inputValue()).toBe('');
});

test('a task whose answer is lost is not created twice', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await show(page, 'room');
  await page.getByRole('button', { name: 'New task' }).click();
  const title = unique('Once');
  await dialog(page).getByLabel('Title').fill(title);
  // The service creates it, but the page never hears of it.
  const pattern = /\/v1\/rooms\/[^/]+\/tasks$/;
  await page.route(pattern, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await add(page).click();
  await dialog(page).getByText('No connection').waitFor();
  await page.unroute(pattern);
  await add(page).click();
  await dialog(page).getByText('Added to').waitFor();
  await dialog(page).getByRole('button', { name: 'Close' }).click();
  await task(page, title).waitFor();
  await page.waitForTimeout(3_500);
  expect(await task(page, title).count()).toBe(1);
});
