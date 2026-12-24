// Signs a person in, and creates the clients of the SDK that act for this person.
import { showRequests } from './requests.js';
import { connectChat, createChat } from './sdk/chat.js';
import { createDrive } from './sdk/drive.js';
import { createMail } from './sdk/mail.js';
import { createTasks } from './sdk/tasks.js';

const CHAT = 'http://localhost:3701';
const DRIVE = 'http://localhost:3702';
const MAIL = 'http://localhost:3703';
const TASKS = 'http://localhost:3704';

/** In your application, this is a request to your own backend, which knows who is signed in. */
export function tokenPath({ name, room, role }) {
  return `/token?${new URLSearchParams({ user: name, room, role })}`;
}

async function getToken(person) {
  const response = await fetch(tokenPath(person), { cache: 'no-store' });
  if (!response.ok) throw new Error(`The server gave no token (${response.status})`);
  const token = await response.text();
  return { token, claims: decode(token) };
}

/** Reads the middle part of a JWT. Only Roomtree checks the signature. */
function decode(token) {
  const base64 = token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function openSession(person) {
  let current = await getToken(person);

  /** The SDK calls this before every request. A new token is needed only every 14 minutes. */
  async function token() {
    if (current.claims.exp * 1000 - Date.now() < 60_000) current = await getToken(person);
    return current.token;
  }

  /** A service refuses a token when your server has changed its key. One new token is enough. */
  const withNewToken = (send) => async (request) => {
    const again = request.clone();
    const response = await send(request);
    if (response.status !== 401) return response;
    current = await getToken(person);
    again.headers.set('authorization', `Bearer ${current.token}`);
    return send(again);
  };

  return {
    person,
    claims: current.claims,
    /** Opens the live connection of this person, for all rooms. */
    connect: ({ onState, onUnread }) =>
      connectChat({
        baseUrl: CHAT,
        token,
        onUnread,
        onState(state, reason) {
          // The next attempt then gets a new token.
          if (reason === 'invalid_token') current.claims.exp = 0;
          onState(state, reason);
        },
        fetch: withNewToken((request) => {
          const place = new URL(request.url).pathname === '/v1/unread' ? 'unread' : 'messages';
          return showRequests(place, person.name).fetch(request);
        }),
      }),
    /** Clients for one action, whose requests are shown in the place with this name. */
    start(place) {
      const { record, fetch: send } = showRequests(place, person.name);
      const fetch = withNewToken(send);
      return {
        chat: createChat({ baseUrl: CHAT, token, fetch }),
        drive: createDrive({ baseUrl: DRIVE, token, fetch }),
        mail: createMail({ baseUrl: MAIL, token, fetch }),
        tasks: createTasks({ baseUrl: TASKS, token, fetch }),
        /** The SDK sends the content of a file without `fetch`, to know the progress. */
        recordContent: (file) =>
          record(
            'PUT',
            `${DRIVE}/v1/files/${file.id}/content`,
            `(${file.size} bytes)`,
          )(200, JSON.stringify(file)),
      };
    },
  };
}

/** Returns the data of a call, or throws an error that a person can read. */
export async function dataOf(call) {
  const { data, error } = await call;
  if (error) {
    const details = (error.errors ?? []).map(({ message }) => `. ${message}`).join('');
    throw new Error(`${error.title} (${error.code})${details}`);
  }
  return data;
}

/** The text for an error, from `dataOf` or from a lost connection. */
export function explain(error) {
  if (!(error instanceof TypeError)) return error.message;
  console.warn(error);
  return `No connection. Open this page at http://localhost:3710/ and check that the example runs.`;
}
