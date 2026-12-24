// Files of drive: saving our examples, showing them, and sending them to the chat or to a task.
import { byId, el } from './dom.js';
import { dataOf, explain } from './session.js';
import { addToTask } from './task-form.js';

/** The only files that this page uploads. */
const EXAMPLES = [
  { name: 'office-plan.png', type: 'image/png' },
  { name: 'budget.csv', type: 'text/csv' },
];

/**
 * Whether an ID can belong to a message or a file. Anyone who attaches things can write what they
 * want, and one ID with a comma would make a request for many IDs fail for all of them.
 */
export const isUuid = (id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

/** Links work for an hour. */
export const hasFreshLinks = (file) => Date.parse(file.links.expiresAt) - Date.now() > 60_000;

/** Shows an image, and offers everything else as a download. */
export function preview(file) {
  const { inline, download } = file.links;
  if (inline && file.contentType.startsWith('image/')) {
    return el(
      'figure',
      {},
      el('img', { src: inline, alt: file.name }),
      el('figcaption', { textContent: file.name }),
    );
  }
  const size = new Intl.NumberFormat('en').format(file.size);
  return el(
    'a',
    { href: download, className: 'download' },
    `Download ${file.name}`,
    ` (${size} bytes)`,
  );
}

export async function saveExamples(view) {
  const { drive, recordContent } = view.session.start('save');
  for (const { name, type } of EXAMPLES) {
    const content = await (await fetch(`files/${name}`)).blob();
    const file = await dataOf(
      drive.uploadFile({ roomId: view.room.id, file: new File([content], name, { type }) }),
    );
    recordContent(file);
  }
}

/** Shows the files of the room, the latest first. `showMessages` opens the chat of a room. */
export async function refreshFiles(view, showMessages) {
  const { drive } = view.session.start('files');
  const { items } = await dataOf(
    drive.GET('/v1/rooms/{id}/files', {
      params: { path: { id: view.room.id }, query: { limit: 20 } },
    }),
  );
  if (view.isOver) return;
  const list = byId('files');
  const shown = new Map([...list.children].map((item) => [item.dataset.id, item]));
  items.forEach((file, index) => {
    let item = shown.get(file.id);
    if (!item) {
      item = fileItem(view, file, showMessages);
      list.insertBefore(item, list.children[index] ?? null);
    } else if (!hasFreshLinks(item.file)) {
      item.firstChild.replaceWith(preview(file));
      item.file = file;
    }
    shown.delete(file.id);
  });
  for (const item of shown.values()) item.remove();
}

function fileItem(view, file, showMessages) {
  const place = `send-${file.id}`;
  const rooms = view.rooms.map(({ id, name }) => el('option', { value: id, textContent: name }));
  const target = el('select', {}, ...rooms);
  target.value = (view.rooms.find(({ parentId }) => parentId) ?? view.room).id;
  const status = el('p', { className: 'status', role: 'status' });
  const send = el('button', { type: 'button', textContent: 'Send to chat' });
  send.addEventListener('click', async () => {
    const room = view.rooms.find(({ id }) => id === target.value);
    send.disabled = true;
    status.textContent = '';
    try {
      // The message has only a reference. The file stays in its room, with the access of that room.
      await dataOf(
        view.session.start(place).chat.POST('/v1/rooms/{id}/messages', {
          params: { path: { id: room.id } },
          body: {
            attachments: [{ type: 'drive.file', id: file.id }],
            clientId: crypto.randomUUID(),
          },
        }),
      );
      const show = el('button', { type: 'button', className: 'link', textContent: 'Show in chat' });
      show.addEventListener('click', () => showMessages(room));
      status.append(`Sent to ${room.name}. `, show);
    } catch (error) {
      status.textContent = explain(error);
    } finally {
      send.disabled = false;
    }
  });
  const requests = el('div');
  requests.dataset.requests = place;
  const task = addToTask(view, { type: 'drive.file', id: file.id }, file.name);
  const label = el('label', {}, 'Send to ', target);
  const actions = el('div', { className: 'actions' }, label, send, task);
  const item = el('li', { file }, preview(file), actions, status, requests);
  item.dataset.id = file.id;
  return item;
}
