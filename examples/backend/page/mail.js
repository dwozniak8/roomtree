// Mail: the mailboxes that a person can open, and one message in a sandboxed frame.
import { byId, el } from './dom.js';
import { closeForm, openForm } from './mail-form.js';
import { dataOf, explain } from './session.js';
import { addToTask } from './task-form.js';

let assigning;
/** In your application, your server assigns a mailbox when it creates an account. */
function assignOnce() {
  assigning ??= fetch('/mailboxes', { method: 'POST' })
    .then(({ ok }) => {
      if (!ok) throw new Error('Mail is not ready yet');
    })
    .catch((error) => {
      assigning = undefined;
      throw error;
    });
  return assigning;
}

/** The folder that is shown of each mailbox, by its ID. The first is the inbox. */
const shownFolders = new Map();

export function closeMail() {
  shownFolders.clear();
  byId('mailboxes').replaceChildren();
  closeMessage();
  closeForm();
}

function closeMessage() {
  latest = undefined;
  byId('mail-message').hidden = true;
  byId('mail-content').replaceChildren();
}

/** Shows the latest messages of every mailbox that this person can open. */
export async function refreshMail(view) {
  await assignOnce();
  const { mail } = view.session.start('mail');
  const { items: mailboxes } = await dataOf(mail.GET('/v1/mailboxes'));
  const lists = await Promise.all(
    mailboxes.map(async (mailbox) => {
      const path = { id: mailbox.id };
      const { items: folders } = await dataOf(
        mail.GET('/v1/mailboxes/{id}/folders', { params: { path } }),
      );
      const folder = shownFolders.get(mailbox.id) ?? 'INBOX';
      const params = { path, query: { folder, limit: 20 } };
      const { items } = await dataOf(mail.GET('/v1/mailboxes/{id}/messages', { params }));
      return {
        mailbox: { ...mailbox, folders, canChange: canChange(view, mailbox) },
        folder,
        items,
      };
    }),
  );
  if (view.isOver) return;
  view.mailboxes = lists.map(({ mailbox }) => mailbox);
  const container = byId('mailboxes');
  const ids = mailboxes.map(({ id }) => id).join();
  // The same elements stay, so that nobody loses the focus.
  if (container.dataset.ids !== ids || !container.childElementCount) {
    container.dataset.ids = ids;
    container.replaceChildren(...lists.map(({ mailbox }) => mailboxItem(view, mailbox)));
    if (!lists.length) container.append(el('li', { textContent: 'No mailbox for this person' }));
  }
  for (const [index, { mailbox, folder, items }] of lists.entries()) {
    // Another folder was chosen meanwhile.
    if (folder !== (shownFolders.get(mailbox.id) ?? 'INBOX')) continue;
    showLetters(view, container.children[index].querySelector('ul'), mailbox, items);
  }
}

/** In the mailbox of a room, a viewer only reads. */
function canChange({ rooms }, { userId, roomId }) {
  return Boolean(userId) || rooms.find(({ id }) => id === roomId)?.role !== 'viewer';
}

function mailboxItem(view, mailbox) {
  const { id, name, address, userId, folders } = mailbox;
  const owner = userId ? 'only for this person' : 'shared by the room';
  const title = el(
    'h3',
    {},
    name ?? address,
    ' ',
    el('small', { textContent: `${address}, ${owner}` }),
  );
  const select = el('select', { ariaLabel: `Folder of ${address}` }, ...folderOptions(folders));
  select.value = 'INBOX';
  select.addEventListener('change', async () => {
    shownFolders.set(id, select.value);
    await act(view, () => refreshMail(view));
  });
  const write = el('button', {
    type: 'button',
    textContent: 'Write',
    ariaLabel: `Write from ${address}`,
    hidden: !mailbox.canChange,
  });
  write.addEventListener('click', () => openForm(view, mailbox));
  const bar = el('div', { className: 'actions folder' }, el('label', {}, 'Folder ', select), write);
  return el('li', {}, title, bar, el('ul'));
}

const folderOptions = (folders) =>
  folders.map(({ path, name }) => el('option', { value: path, textContent: name }));

function showLetters(view, list, mailbox, items) {
  const state = JSON.stringify(
    items.map(({ id, read, flagged, answered }) => [id, read, flagged, answered]),
  );
  if (list.dataset.state === state) return;
  list.dataset.state = state;
  const focused = list.contains(document.activeElement) && document.activeElement.dataset.id;
  list.replaceChildren(...items.map((message) => el('li', {}, letter(view, mailbox, message))));
  if (!items.length) list.append(el('li', { className: 'note', textContent: 'No messages' }));
  if (focused) list.querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus();
}

function letter(view, mailbox, message) {
  const { id, from, subject, read, flagged, answered } = message;
  const marks = [!read && 'unread', flagged && 'flagged', answered && 'answered'];
  const button = el(
    'button',
    { type: 'button', className: read ? 'letter' : 'letter unread' },
    el('span', {
      className: 'sender',
      textContent: from[0]?.name || from[0]?.address || 'Unknown',
    }),
    el('b', { className: 'subject', textContent: subject || '(no subject)' }),
    el('small', { className: 'marks', textContent: marks.filter(Boolean).join(', ') }),
  );
  button.dataset.id = id;
  button.addEventListener('click', () => openMessage(view, mailbox, message));
  return button;
}

/** Runs an action, and shows its error below the message. */
async function act(view, action) {
  const status = byId('mail-status');
  status.textContent = '';
  try {
    await action();
  } catch (error) {
    if (!view.isOver) status.textContent = explain(error);
  }
}

/** The message that was opened last. An earlier one may still be loading. */
let latest;

function openMessage(view, mailbox, { id: messageId, read }) {
  latest = messageId;
  const isOld = () => view.isOver || latest !== messageId;
  return act(view, async () => {
    try {
      const { mail } = view.session.start('mail-message');
      const params = { path: { id: mailbox.id, messageId } };
      const message = await dataOf(mail.GET('/v1/mailboxes/{id}/messages/{messageId}', { params }));
      const html = await mail.loadImages(message);
      if (isOld()) return;
      showMessage(view, mailbox, message, html);
      if (read || !mailbox.canChange) return;
      // Mail never does this by itself.
      await change(mail, message, { read: true });
      if (!isOld()) await refreshMail(view);
    } catch (error) {
      if (!isOld()) throw error;
    }
  });
}

/** Opens an email from a task, wherever it is now. */
export async function openEmail(view, reference) {
  await refreshMail(view);
  const params = { query: { ids: reference } };
  const { items } = await dataOf(view.session.start('').mail.GET('/v1/messages', { params }));
  if (view.isOver) return;
  const [message] = items;
  const mailbox = view.mailboxes.find(({ id }) => id === message?.mailboxId);
  if (!mailbox) throw new Error('This email is not available any more');
  await openMessage(view, mailbox, message);
}

/** Marks or moves a message, which then can have another ID. */
async function change(mail, { mailboxId: id, id: messageId }, body) {
  const params = { path: { id, messageId } };
  return dataOf(mail.PATCH('/v1/mailboxes/{id}/messages/{messageId}', { params, body }));
}

function showMessage(view, mailbox, message, html) {
  const { subject, from, text, hasRemoteImages, attachments } = message;
  byId('mail-subject').textContent = subject || '(no subject)';
  byId('mail-from').textContent = from
    .map(({ name, address }) => `${name} <${address}>`)
    .join(', ');
  byId('mail-note').textContent = hasRemoteImages
    ? 'Mail has removed an image from the internet. It would have told the sender that you read this.'
    : '';
  byId('mail-content').replaceChildren(
    html === null ? el('pre', { textContent: text ?? '', tabIndex: 0 }) : frame(html),
  );
  byId('mail-attachments').replaceChildren(
    ...attachments
      .filter(({ contentId }) => !contentId)
      .map((attachment) => attachmentItem(view, message, attachment)),
  );
  byId('mail-actions').replaceChildren(
    ...(mailbox.canChange ? messageActions(view, mailbox, message) : []),
    // Its `id` changes when it is moved, so a task needs the `reference`. The subject is not a
    // suggestion for the title, because the room of the task may not know this email.
    ...(message.reference
      ? [addToTask(view, { type: 'mail.message', id: message.reference })]
      : []),
  );
  byId('mail-message').hidden = false;
  byId('mail-subject').focus();
}

function messageActions(view, mailbox, message) {
  const { folders } = mailbox;
  const button = (textContent, action) => {
    const element = el('button', { type: 'button', className: 'plain', textContent });
    element.addEventListener('click', () => act(view, () => action(element)));
    return element;
  };
  const start = () => view.session.start('mail-message').mail;
  /** The message is not in this folder any more. */
  const leave = async () => {
    if (latest === message.id) closeMessage();
    await refreshMail(view);
  };
  const select = el('select', {}, ...folderOptions(folders));
  select.value = message.folder;
  let { flagged } = message;
  const trash = folders.find(({ role }) => role === 'trash')?.path;
  return [
    button('Answer', () => openForm(view, mailbox, message, 'answers')),
    button('Forward', () => openForm(view, mailbox, message, 'forwards')),
    button('Mark as unread', async () => {
      await change(start(), message, { read: false });
      await refreshMail(view);
    }),
    button(flagged ? 'Remove flag' : 'Flag', async (element) => {
      await change(start(), message, { flagged: !flagged });
      flagged = !flagged;
      element.textContent = flagged ? 'Remove flag' : 'Flag';
      await refreshMail(view);
    }),
    button('Delete', async () => {
      // From the trash, a message is deleted for good.
      if (message.folder === trash && !confirm('Delete this message for good?')) return;
      const params = { path: { id: message.mailboxId, messageId: message.id } };
      await dataOf(start().DELETE('/v1/mailboxes/{id}/messages/{messageId}', { params }));
      await leave();
    }),
    el('label', {}, 'Move to ', select),
    button('Move', async () => {
      if (select.value === message.folder) return;
      await change(start(), message, { folder: select.value });
      await leave();
    }),
  ];
}

/**
 * Mail has cleaned the HTML, but it is still from a stranger. It never goes into this page itself:
 * without `allow-scripts` and `allow-same-origin`, the frame runs nothing and reaches nothing here.
 */
function frame(html) {
  const iframe = el('iframe', { title: 'Text of the message' });
  iframe.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  iframe.srcdoc = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light">${html}`;
  return iframe;
}

function attachmentItem(view, message, { id: partId, name }) {
  const path = { id: message.mailboxId, messageId: message.id, partId };
  // Drive decides who can add files. This only leaves out what it would refuse.
  const rooms = view.rooms.filter(({ role }) => role !== 'viewer');
  const actions = rooms.length ? [saveActions(view, rooms, path, name)] : [];
  return el('li', {}, downloadButton(view, path, name), ...actions);
}

/** Mail gives the attachment to drive, so it does not pass through this page. */
function saveActions(view, rooms, path, name) {
  const options = rooms.map((room) => el('option', { value: room.id, textContent: room.name }));
  const target = el('select', {}, ...options);
  target.value = (rooms.find(({ id }) => id === view.room.id) ?? rooms[0]).id;
  const button = el('button', { type: 'button', textContent: 'Save', ariaLabel: `Save ${name}` });
  button.addEventListener('click', async () => {
    const room = rooms.find(({ id }) => id === target.value);
    // Saving twice would make two files.
    button.disabled = true;
    await act(view, async () => {
      const { mail } = view.session.start('mail-message');
      await dataOf(
        mail.POST('/v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}/save', {
          params: { path },
          body: { roomId: room.id },
        }),
      );
      if (!view.isOver) byId('mail-status').textContent = `Saved ${name} in ${room.name}`;
    });
    button.disabled = false;
  });
  return el('div', { className: 'actions' }, el('label', {}, 'Save to ', target), button);
}

/** The request needs the token, so a plain link is not enough. */
function downloadButton(view, path, name) {
  const button = el('button', {
    type: 'button',
    className: 'link',
    textContent: `Download ${name}`,
  });
  button.addEventListener('click', async () => {
    const status = byId('mail-status');
    try {
      const content = await dataOf(
        view.session
          .start('')
          .mail.GET('/v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}', {
            params: { path },
            parseAs: 'blob',
          }),
      );
      const href = URL.createObjectURL(content);
      el('a', { href, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
      status.textContent = '';
    } catch (error) {
      status.textContent = explain(error);
    }
  });
  return button;
}
