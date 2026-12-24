// Who can be assigned to a task.
import { el } from './dom.js';
import { dataOf } from './session.js';

/** The people who can be assigned in a room, by the ID of the room. */
export async function loadMembers(view, roomId, tasks) {
  if (!view.members.has(roomId)) {
    const params = { path: { id: roomId }, query: { limit: 200 } };
    const { items } = await dataOf(tasks.GET('/v1/rooms/{id}/members', { params }));
    view.members.set(roomId, items);
  }
  return view.members.get(roomId);
}

/** Choices for the assigned person. A viewer cannot be assigned, because they only read. */
export function personOptions(members, assigneeId) {
  const people = members.filter(({ role }) => role !== 'viewer');
  const options = [
    el('option', { value: '', textContent: 'Nobody' }),
    ...people.map(({ userId, name }) => el('option', { value: userId, textContent: name })),
  ];
  // Someone who has lost access stays assigned until somebody changes it.
  if (assigneeId && !people.some(({ userId }) => userId === assigneeId)) {
    options.push(el('option', { value: assigneeId, textContent: 'Former member' }));
  }
  return options;
}
