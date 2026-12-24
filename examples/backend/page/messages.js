// Messages of chat: loading, asking for news, showing and sending them.
import { byId, el } from './dom.js';
import { hasFreshLinks, isUuid, preview } from './files.js';
import { dataOf } from './session.js';
import { addToTask } from './task-form.js';

/** The kind of attachment that this page can show. Your application can have more. */
const FILE = 'drive.file';
/** What a message is when it is attached to a task. */
const MESSAGE = 'chat.message';

/** Loads the latest messages, and later only what has changed since. */
export async function refreshMessages(view) {
  const { chat, drive, tasks } = view.session.start('messages');
  const path = { id: view.room.id };
  const load = (query) => dataOf(chat.GET('/v1/rooms/{id}/messages', { params: { path, query } }));
  const isFirst = view.lastNumber === undefined;
  let page = await load(isFirst ? {} : { changedAfter: view.lastNumber });
  const { lastNumber } = page;
  const changed = [...page.items];
  // At first, the next page has older messages, which this page does not show.
  while (!isFirst && page.nextCursor !== null) {
    page = await load({ changedAfter: page.nextCursor });
    changed.push(...page.items);
  }
  if (view.isOver) return;
  addMessages(view, changed);
  view.lastNumber = lastNumber;
  if (isFirst && view.wanted) showWanted(view);
  // The messages are visible already. What fails here is tried again in the next round.
  const results = await Promise.allSettled([
    markRead(view),
    loadNames(view),
    loadFiles(view, drive),
    loadTasks(view, tasks),
  ]);
  const failed = results.find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
}

async function markRead(view) {
  const number = Math.max(0, ...[...view.messages.values()].map((message) => message.number));
  if (number <= view.readNumber) return;
  await dataOf(
    view.session.start().chat.PUT('/v1/rooms/{id}/read', {
      params: { path: { id: view.room.id } },
      body: { number },
    }),
  );
  view.readNumber = number;
}

export async function sendMessage(view, text, clientId) {
  const message = await dataOf(
    view.session.start('send').chat.POST('/v1/rooms/{id}/messages', {
      params: { path: { id: view.room.id } },
      body: { text, clientId },
    }),
  );
  if (!view.isOver) addMessages(view, [message]);
}

function addMessages(view, changed) {
  for (const message of changed) view.messages.set(message.id, message);
  draw(view, changed);
}

/** Shows messages, or shows them again after their files or names have come. */
function draw(view, messages) {
  const list = byId('messages');
  const log = list.parentElement;
  const isAtEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  for (const message of messages.toSorted((a, b) => a.number - b.number)) {
    const item = messageItem(view, message);
    const items = [...list.children];
    const old = items.find(({ dataset }) => dataset.id === message.id);
    if (old) {
      const { activeElement } = document;
      const source = old.contains(activeElement) && activeElement.dataset.source;
      const isFocused = old === activeElement;
      old.replaceWith(item);
      if (source) item.querySelector(`[data-source="${CSS.escape(source)}"]`)?.focus();
      if (isFocused) item.focus();
    } else
      list.insertBefore(item, items.find((one) => one.dataset.number > message.number) ?? null);
  }
  if (isAtEnd) log.scrollTop = log.scrollHeight;
}

/** Shows the message of a task. It can be older than the messages that this page loads. */
function showWanted(view) {
  addMessages(view, [view.wanted]);
  const items = [...byId('messages').children];
  const item = items.find(({ dataset }) => dataset.id === view.wanted.id);
  item?.scrollIntoView({ block: 'center' });
  item?.focus({ preventScroll: true });
}

/** Asks once for the tasks of all messages on the screen, and shows them next to the messages. */
async function loadTasks(view, tasks) {
  const messages = [...view.messages.values()].filter(({ deletedAt }) => !deletedAt).slice(-100);
  if (!messages.length) return;
  const attachment = messages.map(({ id }) => `${MESSAGE}:${id}`);
  const items = [];
  // A page of long tasks ends early. Only the cursor says that there are more.
  for (let cursor; cursor !== null; ) {
    const query = { attachment, limit: 200, cursor };
    const page = await dataOf(tasks.GET('/v1/tasks', { params: { query } }));
    if (view.isOver) return;
    items.push(...page.items);
    cursor = page.nextCursor;
  }
  const changed = messages.filter((message) => {
    const isAttached = ({ type, id }) => type === MESSAGE && id === message.id;
    const found = items.filter(({ attachments }) => attachments.some(isAttached));
    const before = JSON.stringify(view.tasksOf.get(message.id) ?? []);
    const now = found.map(({ id, title, state }) => ({ id, title, state }));
    view.tasksOf.set(message.id, now);
    return JSON.stringify(now) !== before;
  });
  draw(view, changed);
}

const fileIds = (message) =>
  message.attachments.filter(({ type }) => type === FILE).map(({ id }) => id);

/** Loads the files of all messages at once, as this person. */
async function loadFiles(view, drive) {
  const messages = [...view.messages.values()];
  const wanted = messages.flatMap(fileIds).filter((id) => {
    const file = view.files.get(id);
    return file === undefined || (file && !hasFreshLinks(file));
  });
  for (const id of wanted) if (!isUuid(id)) view.files.set(id, null);
  for (let rest = [...new Set(wanted.filter(isUuid))]; rest.length; rest = rest.slice(100)) {
    const ids = rest.slice(0, 100);
    const { items } = await dataOf(
      drive.GET('/v1/files', { params: { query: { ids: ids.join(',') } } }),
    );
    if (view.isOver) return;
    // Drive leaves out what is deleted or not accessible, and does not say which.
    for (const id of ids) view.files.set(id, null);
    for (const file of items) view.files.set(file.id, file);
  }
  draw(
    view,
    messages.filter((message) => fileIds(message).some((id) => wanted.includes(id))),
  );
}

/** A message has only the ID of its author. The names are in the list of members. */
async function loadNames(view) {
  const messages = [...view.messages.values()];
  const unnamed = messages.filter(({ authorId }) => authorId && !view.names.has(authorId));
  if (!unnamed.length) return;
  const { items } = await dataOf(
    view.session.start().chat.GET('/v1/rooms/{id}/members', {
      params: { path: { id: view.room.id }, query: { limit: 200 } },
    }),
  );
  if (view.isOver) return;
  // People who have left are not in the list, but their messages stay.
  for (const { authorId } of unnamed) view.names.set(authorId, 'Former member');
  for (const { userId, name } of items) view.names.set(userId, name);
  draw(view, unnamed);
}

function messageItem(view, message) {
  const { authorId, createdAt, deletedAt, attachments, text } = message;
  const time = new Date(createdAt).toLocaleTimeString('en-GB', { timeStyle: 'short' });
  const item = el(
    'li',
    { className: authorId === view.session.claims.sub ? 'own' : '' },
    el('strong', { textContent: view.names.get(authorId) ?? authorId ?? 'System' }),
    ' ',
    el('time', { dateTime: createdAt, textContent: time }),
  );
  if (deletedAt) item.append(el('p', { className: 'missing', textContent: 'Deleted' }));
  if (text) item.append(el('p', { textContent: text }));
  for (const attachment of attachments) item.append(attachmentBox(view, attachment));
  for (const { title, state } of view.tasksOf.get(message.id) ?? []) {
    const label = el('span', {
      className: 'task-state',
      textContent: state === 'done' ? 'Done' : 'To do',
    });
    item.append(el('p', { className: 'task-mark' }, label, ` ${title}`));
  }
  if (!deletedAt) {
    const button = addToTask(view, { type: MESSAGE, id: message.id }, text);
    button.className = 'link';
    item.append(button);
  }
  if (message.id === view.wanted?.id) Object.assign(item, { tabIndex: -1 }).classList.add('wanted');
  Object.assign(item.dataset, { id: message.id, number: message.number });
  return item;
}

function attachmentBox(view, { type, id }) {
  if (type !== FILE) {
    return el('p', { className: 'missing', textContent: `This page cannot show ${type}` });
  }
  const file = view.files.get(id);
  if (file) return el('div', { className: 'attachment' }, preview(file));
  // Drive has not answered. It is asked again in the next round.
  if (file === undefined) return el('p', { className: 'missing', textContent: 'Not loaded yet' });
  return el(
    'p',
    { className: 'missing' },
    el('strong', { textContent: 'Unavailable file' }),
    ` It was deleted, or ${view.session.person.name} has no access to it.`,
  );
}
