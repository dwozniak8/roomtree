// The example page. Start reading here: `openPerson` signs someone in, and `openRoom` shows a room.
import { byId, el } from './dom.js';
import { refreshFiles, saveExamples } from './files.js';
import { closeMail, openEmail, refreshMail } from './mail.js';
import { prepareForm } from './mail-form.js';
import { editMessage, followMessages, refreshDetails, sendMessage } from './messages.js';
import { people, prepareRooms, savePerson, withoutCopies } from './people.js';
import { clearRequests } from './requests.js';
import { dataOf, explain, openSession, tokenPath } from './session.js';
import { closeTaskForm, openTaskForm, prepareTaskForm } from './task-form.js';
import { closeTasks, refreshTasks } from './tasks.js';

const SECONDS_BETWEEN_NEWS = 3;
const TABS = ['chat', 'drive', 'mail', 'tasks'];

const LIVE_TEXT = {
  connecting: 'Connecting…',
  connected: 'Live',
  disconnected: 'The connection is lost. Trying again…',
  stopped: 'Chat has ended the connection.',
};

/**
 * What is on the screen: a session, its rooms and one room, or none after it was lost. `isOver`
 * stops work for an old view.
 */
let view = { isOver: true };
let tab = 'chat';
let personIndex = Number(sessionStorage.getItem('roomtree-example-session') ?? 0);

function replaceView(next) {
  view.isOver = true;
  view.feed?.close();
  if (view.live !== next.live) view.live?.close();
  view = { isOver: false, ...next };
  stopEditing();
  byId('messages').replaceChildren();
  byId('files').replaceChildren();
  closeMail();
  closeTasks();
  closeTaskForm();
  for (const status of document.querySelectorAll('.status')) status.replaceChildren();
  return view;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, SECONDS_BETWEEN_NEWS * 1000));

/** Runs an action, and shows its error next to it. Returns whether it succeeded. */
async function run(status, action) {
  const mine = view;
  try {
    await action();
    if (!mine.isOver) status.textContent = '';
    return !mine.isOver;
  } catch (error) {
    if (!mine.isOver) status.textContent = explain(error);
    return false;
  }
}

function showPeople() {
  const options = people.map(({ name }, index) => {
    const input = el('input', { type: 'radio', name: 'session', checked: index === personIndex });
    input.addEventListener('change', () => openPerson(index));
    return el('label', {}, input, el('span', { textContent: `${index + 1} ${name}` }));
  });
  byId('people').replaceChildren(...options);
}

async function openPerson(index) {
  personIndex = index;
  sessionStorage.setItem('roomtree-example-session', index);
  const person = people[index];
  const lastRoomId = view.room?.id;
  const mine = replaceView({});
  clearRequests();
  byId('rooms').replaceChildren();
  byId('room-title').textContent = 'No room yet';
  showLive('connecting');
  for (const [name, value] of Object.entries(person)) byId('person').elements[name].value = value;
  byId('token-request').textContent = `GET ${tokenPath(person)}`;
  byId('token-claims').textContent = '';
  const signIn = async () => {
    await prepareOnce();
    const session = await openSession(person);
    if (mine.isOver) return;
    byId('token-claims').textContent = JSON.stringify(session.claims, null, 2);
    const rooms = await loadRooms(session);
    if (mine.isOver) return;
    byId('rooms').replaceChildren(...rooms.map(roomItem));
    // The first room below the space, or the space itself.
    const last = rooms.find(({ id }) => id === lastRoomId);
    const room = last ?? rooms.find(({ parentId }) => parentId) ?? rooms[0];
    if (!room) return;
    // One connection for all rooms, until somebody else signs in.
    const live = session.connect({ onState: showLive, onUnread: showCounts });
    openRoom({ session, live, rooms, counts: [] }, room);
  };
  // The services may still be starting.
  while (!(await run(byId('person-status'), signIn)) && !mine.isOver) await pause();
}

/** Rooms form a tree. This page shows its two top levels. */
async function loadRooms(session) {
  const { chat } = session.start('rooms');
  const query = { limit: 200 };
  const { items: top } = await dataOf(chat.GET('/v1/rooms', { params: { query } }));
  const levels = top.map(async (room) => {
    const params = { path: { id: room.id }, query };
    const { items } = await dataOf(chat.GET('/v1/rooms/{id}/children', { params }));
    return [room, ...withoutCopies(items)];
  });
  return (await Promise.all(levels)).flat();
}

function roomItem(room) {
  const button = el(
    'button',
    { type: 'button' },
    el('span', { textContent: room.name }),
    el('small', { textContent: room.isPrivate ? 'private' : '' }),
    el('b'),
  );
  button.dataset.roomId = room.id;
  button.addEventListener('click', () => openRoom(view, room));
  showUnread(button, room, 0);
  return el('li', { className: room.parentId ? 'child' : '' }, button);
}

/** Chat counts to 100. */
function showUnread(button, room, count) {
  const text = count > 99 ? '99+' : String(count || '');
  button.lastChild.textContent = text;
  const label = [room.name, room.isPrivate && 'private', text && `${text} unread`];
  button.ariaLabel = label.filter(Boolean).join(', ');
}

/** `counts` has the followed rooms with something unread. It changes as soon as something is sent. */
function showCounts(counts = view.counts) {
  if (!view.rooms) return;
  view.counts = counts;
  for (const button of byId('rooms').querySelectorAll('button')) {
    const room = view.rooms.find(({ id }) => id === button.dataset.roomId);
    const isRead = room === view.room && tab === 'chat';
    const count = counts.find(({ roomId }) => roomId === room.id)?.unreadCount ?? 0;
    showUnread(button, room, isRead ? 0 : count);
  }
}

function showLive(state) {
  // The same state can come again, and a screen reader should not repeat it.
  if (byId('live').dataset.state === state) return;
  byId('live').textContent = LIVE_TEXT[state];
  byId('live').dataset.state = state;
}

/** `wanted` is a message that a task points to. */
function openRoom({ session, live, rooms, counts }, room, wanted) {
  const mine = replaceView({ session, live, rooms, counts, room, wanted });
  Object.assign(mine, { readNumber: 0, changes: 0 });
  Object.assign(mine, { messages: new Map(), files: new Map(), names: new Map() });
  Object.assign(mine, { tasksOf: new Map(), things: new Map(), members: new Map() });
  Object.assign(mine, { onEdit: startEditing, act: (action) => run(byId('send-status'), action) });
  byId('room-title').textContent = room.name;
  byId('text-label').textContent = `Message to ${room.name}`;
  for (const button of byId('rooms').querySelectorAll('button')) {
    button.ariaCurrent = String(button.dataset.roomId === room.id);
  }
  showCounts();
  followMessages(mine, {
    onChange: () => {
      if (tab === 'chat') void refreshAfterChange(mine);
    },
    onClosed: () => leaveRoom(mine),
  });
  void followNews(mine);
}

/** Many changes at once need only one more round. */
async function refreshAfterChange(mine) {
  mine.isAgain = true;
  if (mine.isRefreshing) return;
  mine.isRefreshing = true;
  while (mine.isAgain && !mine.isOver) {
    mine.isAgain = false;
    await run(byId('work-status'), refresh);
  }
  mine.isRefreshing = false;
}

/** The room was deleted, or this person has lost access to it. */
function leaveRoom(mine) {
  const { session, live, counts, room } = mine;
  const rooms = mine.rooms.filter(({ id }) => id !== room.id);
  replaceView({ session, live, rooms, counts });
  for (const button of byId('rooms').querySelectorAll('button')) {
    if (button.dataset.roomId === room.id) button.parentElement.remove();
  }
  byId('room-title').textContent = 'No room open';
  byId('text-label').textContent = 'Message';
  byId('work-status').textContent = `${room.name} is not available any more. Choose another room.`;
}

/** Messages and counts are live. Everything else is asked for again and again. */
async function followNews(mine) {
  while (!mine.isOver) {
    await pause();
    if (!document.hidden && !mine.isOver) await run(byId('work-status'), refresh);
  }
}

async function refresh() {
  const mine = view;
  if (tab === 'chat') await refreshDetails(mine);
  if (tab === 'drive') await refreshFiles(mine, showInChat);
  if (tab === 'mail') await refreshMail(mine);
  if (tab === 'tasks') await refreshTasks(mine, { message: showMessage, email: showEmail });
}

function showInChat(room) {
  openTab('chat');
  openRoom(view, room);
  byId('chat-tab').focus();
}

function showMessage(room, message) {
  openTab('chat');
  openRoom(view, room, message);
}

function showEmail(reference) {
  openTab('mail');
  void run(byId('work-status'), () => openEmail(view, reference));
}

function openTab(name) {
  tab = name;
  for (const one of TABS) {
    const button = byId(`${one}-tab`);
    button.ariaSelected = String(one === name);
    button.tabIndex = one === name ? 0 : -1;
    document.querySelector(`[aria-labelledby="${one}-tab"]`).hidden = one !== name;
  }
  showCounts();
}

for (const [index, name] of TABS.entries()) {
  const button = byId(`${name}-tab`);
  const open = (next) => {
    openTab(next);
    if (view.room) void run(byId('work-status'), refresh);
  };
  button.addEventListener('click', () => open(name));
  button.addEventListener('keydown', ({ key }) => {
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
    const step = key === 'ArrowRight' ? 1 : TABS.length - 1;
    const next = TABS[(index + step) % TABS.length];
    byId(`${next}-tab`).focus();
    open(next);
  });
}

byId('person').addEventListener('submit', (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.target));
  const person = { ...fields, name: fields.name.trim(), room: fields.room.trim() };
  if (!person.name || !person.room) {
    byId('person-status').textContent = 'Enter a name and a room';
    return;
  }
  savePerson(personIndex, person);
  showPeople();
  void openPerson(personIndex);
});

/** The text that is being sent. The same ID makes it safe to send it again. */
let draft = { text: '', clientId: '' };
let isSending = false;
/** The message that the form changes, instead of sending a new one. */
let edited;

function startEditing(message) {
  edited = message;
  const input = byId('text');
  input.value = message.text;
  input.focus();
  byId('text-label').textContent = 'Edit your message';
  byId('send').textContent = 'Save';
  byId('stop-editing').hidden = false;
}

function stopEditing() {
  if (!edited) return;
  edited = undefined;
  byId('text').value = '';
  byId('text-label').textContent = `Message to ${view.room?.name}`;
  byId('send').textContent = 'Send';
  byId('stop-editing').hidden = true;
}

byId('stop-editing').addEventListener('click', () => {
  stopEditing();
  byId('text').focus();
});
byId('composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = byId('text');
  const text = input.value;
  if (isSending || !text.trim() || !view.room) return;
  const message = edited;
  if (draft.text !== text || draft.roomId !== view.room.id) {
    draft = { text, roomId: view.room.id, clientId: crypto.randomUUID() };
  }
  isSending = true;
  const isSent = await run(byId('send-status'), () =>
    message ? editMessage(view, message.id, text) : sendMessage(view, text, draft.clientId),
  );
  isSending = false;
  if (!isSent) return;
  draft = { text: '', clientId: '' };
  if (message) {
    if (edited === message) stopEditing();
  } else if (input.value === text) input.value = '';
});

byId('save-files').addEventListener('click', async ({ target }) => {
  if (!view.room) return;
  const mine = view;
  target.disabled = true;
  const status = byId('save-status');
  const isSaved = await run(status, async () => {
    await saveExamples(mine);
    await refreshFiles(mine, showInChat);
  });
  if (isSaved) status.textContent = `Saved in ${mine.room.name}`;
  target.disabled = false;
});

prepareForm((mine) => run(byId('work-status'), () => refreshMail(mine)));

prepareTaskForm({
  onSaved: (mine) => (mine.isOver ? undefined : run(byId('work-status'), refresh)),
  onShow: () => {
    byId('task-scope').value = 'room';
    byId('task-state').value = 'todo';
    openTab('tasks');
    byId('tasks-tab').focus();
    if (view.room) void run(byId('work-status'), refresh);
  },
});
byId('new-task').addEventListener('click', ({ target }) => {
  if (view.room) openTaskForm(view, { button: target });
});
for (const id of ['task-scope', 'task-state']) {
  byId(id).addEventListener('change', () => {
    byId('task-status').textContent = '';
    if (view.room) void run(byId('work-status'), refresh);
  });
}

/** Prepares the rooms once, or again after a failure. */
let preparing;
function prepareOnce() {
  preparing ??= prepareRooms().catch((error) => {
    preparing = undefined;
    throw error;
  });
  return preparing;
}

showPeople();
openTab(tab);
await openPerson(personIndex);
