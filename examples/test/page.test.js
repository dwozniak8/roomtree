// Plays the story of the example page in a browser. Start the example first:
//   docker compose -f examples/compose.yaml up --build --wait
import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import {
  become,
  isShown,
  message,
  open,
  openRoom,
  problems,
  room,
  tab,
  unique,
  write,
} from './browser.js';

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

const letters = (page) => page.getByRole('list', { name: 'Messages' });
const letter = (page, name) => letters(page).getByRole('button', { name });

test('Ada reads her mailbox and the shared one, and Cleo only the shared one', async () => {
  const page = await open('Ada');
  await openRoom(page, 'General');
  await tab(page, 'Mail').click();
  await letter(page, /Your offer/).click();
  await page.getByRole('article').getByText('I will answer by Friday').waitFor();
  await letter(page, /The new desks/).click();
  const image = page.frameLocator('iframe').getByAltText('Three desks in a row');
  await image.waitFor();
  await expect.poll(() => image.evaluate((one) => one.naturalWidth)).toBe(240);

  await letter(page, /Order 1042/).click();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download order-1042.csv' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('order-1042.csv');
  expect(await readFile(await download.path(), 'utf8')).toBe('item,count\npaper,20\npens,50\n');

  await become(page, 'Cleo');
  await letter(page, /Order 1042/).waitFor();
  expect(await letters(page).innerText()).not.toMatch(/offer|won|ada@/i);
  await become(page, 'Dan');
  await page.getByText('No mailbox for this person').waitFor();
});

const article = (page) => page.getByRole('article');
const folder = (page, mailbox) => page.getByLabel(`Folder of ${mailbox}`);
const sentTo = async (page, to, subject, text) => {
  const form = page.getByRole('form', { name: /message/i });
  if (to) await form.getByLabel('To').fill(to);
  if (subject) await form.getByLabel('Subject').fill(subject);
  await form.getByLabel('Text').fill(text);
  await form.getByRole('button', { name: 'Send' }).click();
};

test('people write emails, answer and forward them', async () => {
  const page = await open('Ada');
  await tab(page, 'Mail').click();
  const subject = unique('Lunch');
  await page.getByRole('button', { name: 'Write from ada@example.test' }).click();
  await sentTo(page, 'general@example.test, bob@example.com', subject, 'Pizza & <b>salad</b>?');
  // The mail server of the example sends nothing to the internet.
  await page.getByText(/^Sent\. Not to bob@example\.com: .*Relay access denied/).waitFor();

  await become(page, 'Cleo');
  await letter(page, subject).click();
  await article(page).getByText('Pizza & <b>salad</b>?').waitFor();
  await article(page).getByRole('button', { name: 'Answer' }).click();
  await sentTo(page, '', '', 'Yes, please');
  await page.getByText(/^Sent\./).waitFor();
  await letter(page, new RegExp(`${subject}.*answered`)).waitFor();

  await become(page, 'Ada');
  await letter(page, `Re: ${subject}`).click();
  await article(page).getByText('Yes, please').waitFor();
  await article(page).getByText('> Pizza & <b>salad</b>?').waitFor();

  await letter(page, /Order 1042/)
    .last()
    .click();
  await article(page).getByRole('button', { name: 'Forward' }).click();
  const forwarded = unique('Fwd: Order');
  await sentTo(page, 'ada@example.test', forwarded, 'For you');
  await page.getByText(/^Sent\./).waitFor();
  await letter(page, forwarded).click();
  await article(page).getByRole('button', { name: 'Download order-1042.csv' }).waitFor();
});

test('a received attachment goes to a room, and a file of a room into an email', async () => {
  const page = await open('Ada');
  await openRoom(page, 'Management');
  await tab(page, 'Mail').click();
  await letter(page, /Order 1042/)
    .last()
    .click();
  const attachments = page.getByRole('list', { name: 'Attachments' });
  await attachments.getByLabel('Save to').selectOption({ label: 'Management' });
  await attachments.getByRole('button', { name: 'Save order-1042.csv' }).click();
  await page.getByText('Saved order-1042.csv in Management').waitFor();
  await tab(page, 'Drive').click();
  const files = page.getByRole('list', { name: 'Files' }).getByRole('listitem');
  await files.filter({ hasText: 'order-1042.csv' }).first().waitFor();

  await tab(page, 'Mail').click();
  await page.getByRole('button', { name: 'Write from ada@example.test' }).click();
  const choices = page.getByRole('group', { name: 'Files from Management' });
  await choices
    .getByRole('checkbox', { name: /order-1042\.csv/ })
    .first()
    .check();
  const subject = unique('The order');
  await sentTo(page, 'general@example.test', subject, 'Here is the file');
  await page.getByText(/^Sent\./).waitFor();
  // Only the reference has left the page.
  const request = page.getByRole('group').filter({ hasText: /POST \/v1\/mailboxes\/.*\/messages/ });
  await request.first().locator('summary').click();
  expect(await request.first().innerText()).toContain('"type": "drive.file"');

  // Cleo cannot see Management, but the email has a copy of the file.
  await become(page, 'Cleo');
  await letter(page, subject).click();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download order-1042.csv' }).click();
  const content = await readFile(await (await downloading).path(), 'utf8');
  expect(content).toBe('item,count\npaper,20\npens,50\n');
  const rooms = attachments.getByLabel('Save to').getByRole('option');
  expect(await rooms.allInnerTexts()).toEqual(['acme', 'General']);
  expect(await page.getByRole('list', { name: 'Messages' }).innerText()).not.toContain('offer');
});

test('a file that has disappeared stops the email, and it can be corrected', async () => {
  const page = await open('Ada');
  await openRoom(page, 'Management');
  await tab(page, 'Drive').click();
  await page.getByRole('button', { name: 'Save our example files' }).click();
  await page.getByText('Saved in Management').waitFor();
  await tab(page, 'Mail').click();
  await page.getByRole('button', { name: 'Write from ada@example.test' }).click();
  const file = page
    .getByRole('group', { name: 'Files from Management' })
    .getByRole('checkbox', { name: /budget\.csv/ })
    .first();
  // A file that nobody has.
  await file.evaluate((input) => {
    input.value = '019b0000-0000-7000-8000-000000000000';
  });
  await file.check();
  const subject = unique('Without the file');
  await sentTo(page, 'ada@example.test', subject, 'Hello');
  await page.getByText('(attachment_unavailable)').waitFor();
  problems.splice(0);
  await file.uncheck();
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByText(/^Sent\./).waitFor();
  await letter(page, subject).waitFor();
});

test('an email whose answer is lost is not sent twice', async () => {
  const page = await open('Ada');
  await tab(page, 'Mail').click();
  const subject = unique('Once');
  await page.getByRole('button', { name: 'Write from ada@example.test' }).click();
  // The service sends it, but the page never hears of it.
  const pattern = /\/v1\/mailboxes\/[^/]+\/messages$/;
  await page.route(pattern, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await sentTo(page, 'ada@example.test', subject, 'Hello');
  await page.getByText('No answer, so it may have been sent').waitFor();
  problems.splice(0);
  await page.unroute(pattern);
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByText(/^Sent\./).waitFor();
  await letter(page, subject).waitFor();
  await page.waitForTimeout(3_500);
  expect(await letter(page, subject).count()).toBe(1);
});

test('an answer to an HTML email keeps what was typed as text', async () => {
  const page = await open('Cleo');
  await tab(page, 'Mail').click();
  await letter(page, /^Tom Berg The new desks/)
    .last()
    .click();
  await article(page).getByRole('button', { name: 'Answer' }).click();
  const text = `${unique('Is 2 < 3 &')} <b>true</b>?`;
  // Another request with the same `clientId` is still sending it, so the page asks again.
  let isFirst = true;
  await page.route(/\/v1\/mailboxes\/[^/]+\/messages$/, (route) => {
    if (!isFirst) return route.continue();
    isFirst = false;
    const { clientId } = route.request().postDataJSON();
    const json = { clientId, state: 'sending', reference: null, savedToSent: null, rejected: [] };
    return route.fulfill({ json, headers: { 'access-control-allow-origin': '*' } });
  });
  const subject = unique('Re: Furniture');
  await sentTo(page, 'general@example.test', subject, text);
  await page.getByText('An earlier request is still sending it').waitFor();
  await page.getByText(/^Sent\./).waitFor();
  await letter(page, subject).click();
  const shown = page.frameLocator('iframe');
  await shown.getByText(text).waitFor();
  await shown.getByAltText('Three desks in a row').waitFor();
});

test('an email is flagged, moved, and deleted in two steps', async () => {
  const page = await open('Ada');
  await tab(page, 'Mail').click();
  const subject = unique('Old news');
  await page.getByRole('button', { name: 'Write from ada@example.test' }).click();
  await sentTo(page, 'ada@example.test', subject, 'Hello');
  await letter(page, new RegExp(`${subject}.*unread`)).click();
  await letter(page, new RegExp(`${subject}$`)).waitFor();
  const button = (name) => article(page).getByRole('button', { name, exact: true });
  await button('Flag').click();
  await letter(page, new RegExp(`${subject}.*flagged`)).waitFor();
  await article(page).getByLabel('Move to').selectOption('Junk');
  await button('Move').click();
  await letter(page, subject).waitFor({ state: 'detached' });
  await folder(page, 'ada@example.test').selectOption('Junk');
  await letter(page, subject).click();
  await button('Delete').click();
  await letter(page, subject).waitFor({ state: 'detached' });
  await folder(page, 'ada@example.test').selectOption('Trash');
  await letter(page, subject).click();
  // Only from here it is for good, so the page asks first.
  page.once('dialog', (dialog) => dialog.dismiss());
  await button('Delete').click();
  await letter(page, subject).waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await button('Delete').click();
  await letter(page, subject).waitFor({ state: 'detached' });
});

test('an email that attacks its reader does nothing', async () => {
  const page = await open('Ada');
  const asked = [];
  page.on('request', (request) => asked.push(request.url()));
  await tab(page, 'Mail').click();
  await letter(page, /You have won!/).click();
  const text = page.frameLocator('iframe');
  await text.getByText('Mail has removed everything dangerous').waitFor();
  // Its harmless styles stay.
  const color = await text.locator('h1').evaluate((title) => getComputedStyle(title).color);
  expect(color).toBe('rgb(176, 0, 32)');
  expect(
    await text.locator('script, form, input, img, [onclick], [href^=javascript]').count(),
  ).toBe(0);
  await page.getByText('Mail has removed an image from the internet').waitFor();
  expect(await page.title()).toBe('Roomtree example');
  expect(asked.filter((url) => url.includes('example.net'))).toEqual([]);

  // The frame would stop an attack that mail does not know.
  await page.locator('iframe').evaluate((frame) => {
    frame.srcdoc = `<p>Frame</p><script>parent.document.title = 'attacked'</script>
      <img src="x" onerror="parent.document.title = 'attacked'">
      <img src="https://example.net/tracker.png">`;
  });
  await text.getByText('Frame').waitFor();
  await page.waitForTimeout(300);
  expect(await page.title()).toBe('Roomtree example');
  // The browser has reported what it stopped.
  const stopped = problems.splice(0).join();
  expect(stopped).toContain('Blocked script execution');
  expect(stopped).toMatch(/tracker\.png' violates .* The action has been blocked/);
});

test('visitors cannot add files of their own', async () => {
  const page = await open('Ada');
  for (const name of ['Chat', 'Drive', 'Mail', 'Tasks']) {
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

test('the policy of the page stops scripts and requests to other addresses', async () => {
  const page = await open('Dan');
  const stopped = await page.evaluate(async () => {
    const directives = [];
    document.addEventListener('securitypolicyviolation', ({ effectiveDirective }) => {
      directives.push(effectiveDirective);
    });
    // The dashboard is an address that exists, but the page does not need it.
    const other = 'http://localhost:3700/health/live';
    await fetch(other).catch(() => {});
    document.body.append(
      Object.assign(document.createElement('script'), { textContent: 'window.hasRun = true' }),
      Object.assign(new Image(), { src: other }),
      Object.assign(document.createElement('iframe'), { src: other }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { directives: directives.sort(), hasRun: window.hasRun };
  });
  expect(stopped).toEqual({
    directives: ['connect-src', 'frame-src', 'img-src', 'script-src-elem'],
    hasRun: undefined,
  });
  // The browser has reported each of them.
  problems.length = 0;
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

test('a name of spaces is refused with a message', async () => {
  const page = await open('Dan');
  await page.getByRole('textbox', { name: 'Name' }).fill('  ');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Enter a name and a room').waitFor();
  await page.getByRole('radio', { name: 'Dan' }).waitFor({ state: 'attached' });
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
  for (const name of ['Chat', 'Drive', 'Mail', 'Tasks']) {
    await tab(page, name).click();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(390);
  }
});
