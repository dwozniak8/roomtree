// Messages of chat: showing them as they change, sending, editing and deleting them.
import { byId, el } from './dom.js';
import { hasFreshLinks, isUuid, preview } from './files.js';
import { dataOf } from './session.js';
import { addToTask } from './task-form.js';

/** The kind of attachment that this page can show. Your application can have more. */
const FILE = 'drive.file';
/** What a message is when it is attached to a task. */
const MESSAGE = 'chat.message';

/** Shows the messages of the room, and every change as soon as it happens. */
export function followMessages(view, { onChange, onClosed }) {
  view.feed = view.live.openRoom(view.room.id, {
    onMessages(messages) {
      const isFirst = !view.hasMessages;
      view.hasMessages = true;
      const isChanged = ({ id, changeNumber }) =>
        view.messages.get(id)?.changeNumber !== changeNumber;
      addMessages(view, messages.filter(isChanged));
      if (isFirst && view.wanted) showWanted(view);
      onChange();
    },
    onClosed,
  });
}

/** Loads what belongs to the messages. What fails here is tried again in the next round. */
export async function refreshDetails(view) {
  if (!view.hasMessages) return;
  const { drive, tasks } = view.session.start('details');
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
  if (document.hidden) return;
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

export async function editMessage(view, id, text) {
  const message = await dataOf(
    view.session.start('send').chat.PATCH('/v1/messages/{id}', {
      params: { path: { id } },
      body: { text },
    }),
  );
  if (!view.isOver) addMessages(view, [message]);
}

/** The change comes back over the live connection, like for everyone else. */
const deleteMessage = (view, id) =>
  dataOf(view.session.start('send').chat.DELETE('/v1/messages/{id}', { params: { path: { id } } }));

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
  const { authorId, createdAt, editedAt, deletedAt, attachments, text } = message;
  const isOwn = authorId === view.session.claims.sub;
  const time = new Date(createdAt).toLocaleTimeString('en-GB', { timeStyle: 'short' });
  const item = el(
    'li',
    { className: isOwn ? 'own' : '' },
    el('strong', { textContent: view.names.get(authorId) ?? authorId ?? 'System' }),
    ' ',
    el('time', { dateTime: createdAt, textContent: time }),
  );
  if (editedAt && !deletedAt) item.append(' ', el('small', { textContent: 'edited' }));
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
    const actions = el('p', { className: 'message-actions' }, button);
    if (isOwn) actions.append(...ownActions(view, message));
    item.append(actions);
  }
  if (message.id === view.wanted?.id) Object.assign(item, { tabIndex: -1 }).classList.add('wanted');
  Object.assign(item.dataset, { id: message.id, number: message.number });
  return item;
}

/** Chat lets only the author edit a message. An admin could delete it too, but not on this page. */
function ownActions(view, message) {
  const edit = el('button', { type: 'button', className: 'link', textContent: 'Edit' });
  edit.dataset.source = 'edit';
  edit.addEventListener('click', () => view.onEdit(message));
  const remove = el('button', { type: 'button', className: 'link', textContent: 'Delete' });
  remove.dataset.source = 'delete';
  remove.addEventListener('click', () => {
    if (remove.textContent === 'Delete') remove.textContent = 'Delete for everyone?';
    else void view.act(() => deleteMessage(view, message.id));
  });
  return message.text ? [edit, remove] : [remove];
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
