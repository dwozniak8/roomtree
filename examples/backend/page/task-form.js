// "Add to task": a new task, or one that is there, for a message, an email or a file.
import { loadMembers, personOptions } from './assign.js';
import { byId, el } from './dom.js';
import { dataOf, explain } from './session.js';

/** What is being added, or undefined while the form is closed. */
let draft;

/** A button that opens the form. `title` is a suggestion that everyone in the room may read. */
export function addToTask(view, attachment, title) {
  const button = el('button', { type: 'button', textContent: 'Add to task' });
  button.dataset.source = `${attachment.type} ${attachment.id}`;
  button.addEventListener('click', () => openTaskForm(view, { attachment, title, button }));
  return button;
}

export function openTaskForm(view, { attachment, title = '', button }) {
  // It stays the same until the form closes, so a lost answer does not make two tasks.
  draft = { view, attachment, button, clientId: crypto.randomUUID() };
  const form = byId('task-form');
  form.reset();
  form.elements.title.value = title.replace(/\s+/g, ' ').trim().slice(0, 200);
  byId('task-fields').hidden = false;
  byId('task-form-title').textContent = attachment ? 'Add to task' : 'New task';
  byId('task-form-status').replaceChildren();
  byId('task-form-note').textContent = attachment
    ? `Everyone in ${view.room.name} can read the title. What is attached opens only for people who can see it anyway.`
    : `Everyone in ${view.room.name} can read it.`;
  byId('task-choice').hidden = !attachment;
  form.elements.task.replaceChildren(el('option', { value: '', textContent: 'A new task' }));
  form.elements.assigneeId.replaceChildren(...personOptions([]));
  byId('task-save').hidden = false;
  byId('task-cancel').textContent = 'Cancel';
  showFields();
  byId('task-dialog').showModal();
  form.elements.title.focus();
  void loadChoices(draft);
}

/** Closes the form when another person or room is chosen. */
export function closeTaskForm() {
  if (byId('task-dialog').open) byId('task-dialog').close();
}

/** A task that is there already has a title and a person. */
function showFields() {
  const { task, title } = byId('task-form').elements;
  byId('task-new').hidden = task.value !== '';
  title.required = task.value === '';
}

async function loadChoices(mine) {
  const { view, attachment } = mine;
  const { tasks } = view.session.start('task-add');
  const form = byId('task-form');
  try {
    const params = { path: { id: view.room.id }, query: { state: 'todo', limit: 50 } };
    const [members, open] = await Promise.all([
      loadMembers(view, view.room.id, tasks),
      attachment && dataOf(tasks.GET('/v1/rooms/{id}/tasks', { params })),
    ]);
    if (draft !== mine) return;
    const { assigneeId, task } = form.elements;
    const chosen = assigneeId.value;
    assigneeId.replaceChildren(...personOptions(members));
    assigneeId.value = chosen;
    task.append(...(open?.items ?? []).map(({ id, title }) => new Option(title, id)));
  } catch (error) {
    // A new task for nobody is still possible.
    if (draft === mine) byId('task-form-status').textContent = explain(error);
  }
}

async function save({ view, attachment, clientId }, { task, title, assigneeId }) {
  const { tasks } = view.session.start('task-add');
  if (task) {
    // One thing at a time, so two people who do this at once lose nothing.
    const params = { path: { id: task } };
    return dataOf(tasks.POST('/v1/tasks/{id}/attachments', { params, body: attachment }));
  }
  return dataOf(
    tasks.POST('/v1/rooms/{id}/tasks', {
      params: { path: { id: view.room.id } },
      body: {
        title: title.trim(),
        assigneeId: assigneeId || null,
        attachments: attachment ? [attachment] : [],
        clientId,
      },
    }),
  );
}

/** `onSaved` loads again what is on the screen, and `onShow` opens the list with the task. */
export function prepareTaskForm({ onSaved, onShow }) {
  const [dialog, form] = [byId('task-dialog'), byId('task-form')];
  const submit = byId('task-save');
  form.elements.task.addEventListener('change', showFields);
  byId('task-cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    const { button } = draft ?? {};
    draft = undefined;
    // The message may have been drawn again meanwhile, with another button.
    const source = button?.dataset.source;
    const same = source && document.querySelector(`[data-source="${CSS.escape(source)}"]`);
    (same ?? button)?.focus();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const mine = draft;
    if (!mine || submit.disabled) return;
    const status = byId('task-form-status');
    submit.disabled = true;
    status.textContent = '';
    try {
      const task = await save(mine, Object.fromEntries(new FormData(form)));
      mine.view.changes += 1;
      if (draft !== mine) return;
      const show = el('button', {
        type: 'button',
        className: 'link',
        textContent: 'Show in Tasks',
      });
      show.addEventListener('click', () => {
        dialog.close();
        onShow();
      });
      byId('task-fields').hidden = true;
      submit.hidden = true;
      byId('task-cancel').textContent = 'Close';
      status.replaceChildren(`Added to “${task.title}”. `, show);
      show.focus();
      await onSaved(mine.view);
    } catch (error) {
      if (draft === mine) status.textContent = explain(error);
    } finally {
      submit.disabled = false;
    }
  });
}
