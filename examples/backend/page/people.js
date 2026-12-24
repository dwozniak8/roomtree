// The four people, and the rooms in which they meet.
import { dataOf, openSession } from './session.js';

const ADA = { name: 'Ada', room: 'acme', role: 'admin' };
const BEN = { name: 'Ben', room: 'acme', role: 'member' };
const CLEO = { name: 'Cleo', room: 'acme', role: 'member' };
/** Works for another customer. */
const DAN = { name: 'Dan', room: 'globex', role: 'member' };

const KEY = 'roomtree-example-people';

export const people = load() ?? [ADA, BEN, CLEO, DAN];

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    const isValid =
      saved?.length === 4 && saved.every(({ name, room, role }) => name && room && role);
    return isValid ? saved : undefined;
  } catch {
    return undefined;
  }
}

export function savePerson(index, person) {
  people[index] = person;
  localStorage.setItem(KEY, JSON.stringify(people));
}

/**
 * Two browsers that open the page for the first time together create its rooms twice. Everyone uses
 * the oldest ones. Other rooms stay as they are.
 */
export function withoutCopies(rooms) {
  const purposes = new Set();
  return rooms
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
    .filter(({ metadata: { example } }) => {
      const isCopy = example !== undefined && purposes.has(example);
      purposes.add(example);
      return !isCopy;
    });
}

/**
 * Creates the rooms of Acme when they are missing. `General` is for all three. `Management` is
 * private, and Cleo is not in it.
 */
export async function prepareRooms() {
  // Two windows that open together must not create them twice.
  await navigator.locks.request('roomtree-example-rooms', async () => {
    const [ada, ben, cleo] = await Promise.all([ADA, BEN, CLEO].map(openSession));
    // Everyone exists in Roomtree from their first request, and can then be added to a room.
    const [{ room: space }] = await Promise.all(
      [ada, ben, cleo].map((session) => dataOf(session.start().chat.GET('/v1/me'))),
    );
    const path = { id: space.id };
    const { items } = await dataOf(
      ada.start().chat.GET('/v1/rooms/{id}/children', { params: { path, query: { limit: 200 } } }),
    );
    const { chat } = ada.start('setup');
    const create = async (name, isPrivate, ...members) => {
      // Names are not unique, so the page recognises its own rooms by their metadata.
      if (items.some(({ metadata }) => metadata.example === name)) return;
      await dataOf(
        chat.POST('/v1/rooms/{id}/children', {
          params: { path },
          body: {
            name,
            isPrivate,
            members: members.map(({ name: userId }) => ({ userId, role: 'member' })),
            metadata: { example: name },
          },
        }),
      );
    };
    await create('General', false, BEN, CLEO);
    await create('Management', true, BEN);
  });
}
