// Things that are attached to tasks. Tasks has only their IDs, and their own services know the rest.
import { el } from './dom.js';
import { hasFreshLinks, isUuid, preview } from './files.js';
import { dataOf } from './session.js';

/**
 * Loads things of one type, as this person. A service leaves out what is deleted or not accessible,
 * and does not say which. Only mail can also say that it does not know at the moment.
 */
const loaders = {
  'chat.message': async ({ chat }, query) => {
    const { items } = await dataOf(chat.GET('/v1/messages', { params: { query } }));
    return { found: items.map((message) => [message.id, message]) };
  },
  'drive.file': async ({ drive }, query) => {
    const { items } = await dataOf(drive.GET('/v1/files', { params: { query } }));
    return { found: items.map((file) => [file.id, file]) };
  },
  'mail.message': async ({ mail }, query) => {
    const { items, unavailable } = await dataOf(mail.GET('/v1/messages', { params: { query } }));
    // The `id` of an email changes when it is moved. Its `reference` does not.
    return { found: items.map((message) => [message.reference, message]), unavailable };
  },
};

/** One request for up to so many things. The IDs of emails are long, and an address has a limit. */
const AT_ONCE = { 'chat.message': 100, 'drive.file': 100, 'mail.message': 40 };

/** What an ID of each type looks like. Only these are asked for: see `isUuid`. */
const isValid = {
  'chat.message': isUuid,
  'drive.file': isUuid,
  'mail.message': (id) => /^[\w-]+$/.test(id),
};

const keyOf = ({ type, id }) => `${type} ${id}`;
const isStale = (thing) => thing?.links && !hasFreshLinks(thing);

/** Loads what is attached to all tasks on the screen, in one request for each service. */
export async function loadThings(view, tasks, clients) {
  const wanted = tasks.flatMap(({ attachments }) => attachments);
  const loads = Object.entries(loaders).flatMap(([type, load]) => {
    const ids = wanted
      .filter((one) => one.type === type)
      .filter((one) => {
        const thing = view.things.get(keyOf(one));
        return thing === undefined || isStale(thing);
      })
      .map(({ id }) => id);
    for (const id of ids) if (!isValid[type](id)) view.things.set(keyOf({ type, id }), null);
    const groups = [];
    for (
      let rest = [...new Set(ids.filter(isValid[type]))];
      rest.length;
      rest = rest.slice(AT_ONCE[type])
    ) {
      groups.push(rest.slice(0, AT_ONCE[type]));
    }
    return groups.map(async (group) => {
      const { found, unavailable = [] } = await load(clients, { ids: group.join(',') });
      for (const id of group) {
        if (!unavailable.includes(id)) view.things.set(keyOf({ type, id }), null);
      }
      for (const [id, thing] of found) view.things.set(keyOf({ type, id }), thing);
    });
  });
  // One service that is not available does not hide the things of the others.
  const results = await Promise.allSettled(loads);
  const failed = results.find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
}

const missing = (...content) => ({ name: 'unavailable thing', box: el('p', {}, ...content) });

function button(textContent, action) {
  const element = el('button', { type: 'button', className: 'link', textContent });
  element.addEventListener('click', action);
  return element;
}

/** Shows one attached thing, with a way to open it. `show` opens a message or an email. */
function describe(view, { type, id }, show) {
  if (!loaders[type]) return missing(`This page cannot show ${type}`);
  const thing = view.things.get(keyOf({ type, id }));
  // Its service has not answered. It is asked again in the next round.
  if (thing === undefined) return missing('Not loaded yet');
  if (thing === null) {
    return missing(
      el('strong', { textContent: 'Unavailable' }),
      ` It was deleted, or ${view.session.person.name} has no access to it.`,
    );
  }
  if (type === 'drive.file') return { name: thing.name, box: preview(thing) };
  if (type === 'mail.message') {
    const subject = thing.subject || '(no subject)';
    const from = thing.from[0]?.name || thing.from[0]?.address || 'Unknown';
    return {
      name: subject,
      box: el(
        'p',
        {},
        el('strong', { textContent: `Email from ${from}` }),
        ` ${subject} `,
        button('Open email', () => show.email(id)),
      ),
    };
  }
  if (thing.deletedAt) return missing('The message was deleted');
  const text = thing.text || 'A message without text';
  const box = el('p', {}, el('strong', { textContent: 'Message' }), ` ${text} `);
  // This page lists only the two top levels of rooms.
  const room = view.rooms.find((one) => one.id === thing.roomId);
  if (room) box.append(button(`Show in ${room.name}`, () => show.message(room, thing)));
  return { name: text, box };
}

export function thingItem(view, attachment, { show, onDetach }) {
  const { name, box } = describe(view, attachment, show);
  const isMissing = name === 'unavailable thing';
  const detach = button('Detach', onDetach);
  detach.ariaLabel = `Detach ${name.slice(0, 80)}`;
  detach.dataset.focus = `detach ${keyOf(attachment)}`;
  return el('li', { className: isMissing ? 'missing' : 'thing' }, box, detach);
}
