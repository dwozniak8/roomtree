// Tasks: a person's own list from all rooms, or the list of the open room.
import { loadMembers, personOptions } from './assign.js';
import { loadThings, thingItem } from './attached.js';
import { byId, el } from './dom.js';
import { dataOf, explain } from './session.js';

const LIMIT = 50;

export function closeTasks() {
  byId('tasks').replaceChildren();
  byId('tasks-note').textContent = '';
}

const filters = () => ({ scope: byId('task-scope').value, state: byId('task-state').value });

/** Shows the chosen list. `show` opens a message or an email of a task. */
export async function refreshTasks(view, show) {
  const clients = view.session.start('tasks');
  const { scope, state } = filters();
  const { changes } = view;
  const query = { state, limit: LIMIT };
  const { items, nextCursor } = await dataOf(
    scope === 'mine'
      ? clients.tasks.GET('/v1/tasks', { params: { query: { ...query, assigneeId: 'me' } } })
      : clients.tasks.GET('/v1/rooms/{id}/tasks', {
          params: { path: { id: view.room.id }, query },
        }),
  );
  /** Another list was chosen, or a task was changed, while this one was on its way. */
  const isOld = () => {
    const now = filters();
    return view.isOver || view.changes !== changes || now.scope !== scope || now.state !== state;
  };
  if (isOld()) return;
  const nothing = state === 'todo' ? 'Nothing to do' : 'Nothing finished yet';
  const where = scope === 'mine' ? `for ${view.session.person.name}` : `in ${view.room.name}`;
  const more = nextCursor ? `These are the first ${items.length}.` : '';
  byId('tasks-note').textContent = items.length ? more : `${nothing} ${where}.`;
  draw(view, items, show);
  // The tasks are visible already. What fails here is tried again in the next round.
  const rooms = [...new Set(items.map(({ roomId }) => roomId))];
  const results = await Promise.allSettled([
    loadThings(view, items, clients),
    ...rooms.map((roomId) => loadMembers(view, roomId, clients.tasks)),
  ]);
  if (isOld()) return;
  draw(view, items, show);
  const failed = results.find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
}

/** Replaces only what has changed, so that nobody loses the focus or an open choice. */
function draw(view, tasks, show) {
  const list = byId('tasks');
  const ids = new Set(tasks.map(({ id }) => id));
  let hadFocus = false;
  for (const item of [...list.children].filter(({ dataset }) => !ids.has(dataset.id))) {
    hadFocus ||= item.contains(document.activeElement);
    item.remove();
  }
  const shown = new Map([...list.children].map((item) => [item.dataset.id, item]));
  tasks.forEach((task, index) => {
    const item = taskItem(view, task, show);
    const old = shown.get(task.id);
    // What is on the screen, with the things and the names in it.
    const isSame = old?.look === item.look;
    const next = isSame ? old : item;
    const focused = !isSame && old?.contains(document.activeElement) && document.activeElement;
    if (old && !isSame) old.replaceWith(item);
    if (list.children[index] !== next) list.insertBefore(next, list.children[index] ?? null);
    if (focused) next.querySelector(`[data-focus="${CSS.escape(focused.dataset.focus)}"]`)?.focus();
  });
  if (hadFocus) list.focus();
}

function taskItem(view, task, show) {
  const { id, roomId, title, description, state, assigneeId, authorId, attachments } = task;
  const room = view.rooms.find((one) => one.id === roomId);
  const path = { id };
  const change = (body) => (tasks) =>
    dataOf(tasks.PATCH('/v1/tasks/{id}', { params: { path }, body }));
  const act = (action, done) => changeTask(view, action, done, show);

  const box = el('input', { type: 'checkbox', checked: state === 'done' });
  box.dataset.focus = 'done';
  box.addEventListener('change', async () => {
    const isDone = box.checked;
    const isChanged = await act(
      change({ state: isDone ? 'done' : 'todo' }),
      `${isDone ? 'Finished' : 'Opened again'}: ${title}`,
    );
    if (!isChanged) box.checked = !isDone;
  });

  const person = el('select', {}, ...personOptions(view.members.get(roomId) ?? [], assigneeId));
  person.value = assigneeId ?? '';
  person.dataset.focus = 'person';
  person.addEventListener('change', async () => {
    const { textContent: name } = person.selectedOptions[0];
    // Only this field, so it does not undo what somebody else changes at the same time.
    const isChanged = await act(change({ assigneeId: person.value || null }), `${name}: ${title}`);
    if (!isChanged) person.value = assigneeId ?? '';
  });

  const actions = el('div', { className: 'actions' }, el('label', {}, 'Assigned to ', person));
  if (authorId === view.session.claims.sub || room?.role === 'admin') {
    const remove = el('button', { type: 'button', className: 'plain', textContent: 'Delete' });
    remove.ariaLabel = `Delete ${title}`;
    remove.dataset.focus = 'delete';
    remove.addEventListener('click', () => {
      if (!confirm('Delete this task for good?')) return;
      const params = { params: { path } };
      void act((tasks) => dataOf(tasks.DELETE('/v1/tasks/{id}', params)), `Deleted: ${title}`);
    });
    actions.append(remove);
  }

  const things = attachments.map((attachment) =>
    thingItem(view, attachment, {
      show,
      onDetach: () => {
        const { type, id: attachmentId } = attachment;
        const params = { path: { id, type, attachmentId } };
        const url = '/v1/tasks/{id}/attachments/{type}/{attachmentId}';
        void act((tasks) => dataOf(tasks.DELETE(url, { params })), `Detached from: ${title}`);
      },
    }),
  );
  const item = el(
    'li',
    {},
    el('label', { className: 'title' }, box, el('span', { textContent: title })),
    el('p', { className: 'note', textContent: `In ${room?.name ?? 'another room'}` }),
    ...(description ? [el('p', { className: 'description', textContent: description })] : []),
    ...(things.length ? [el('ul', { ariaLabel: 'Attached' }, ...things)] : []),
    actions,
  );
  item.dataset.id = id;
  item.look = `${item.innerHTML} ${state} ${assigneeId}`;
  return item;
}

/** Changes a task, and loads the list again. Returns whether it succeeded. */
async function changeTask(view, action, done, show) {
  const status = byId('task-status');
  status.textContent = '';
  try {
    await action(view.session.start('task-change').tasks);
    if (view.isOver) return true;
    // A list that was loaded before this change is old now.
    view.changes += 1;
    status.textContent = done;
    await refreshTasks(view, show);
    return true;
  } catch (error) {
    if (!view.isOver) status.textContent = explain(error);
    return false;
  }
}
