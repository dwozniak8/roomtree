import createClient, { type Client } from 'openapi-fetch';
import type { paths } from './schema.js';

export type { Member, Problem, paths, Room, Service, User } from './schema.js';

export interface RoomtreeOptions {
  /** Address of a Roomtree service, such as `https://chat.example.com`. */
  baseUrl: string;
  /**
   * Returns a user token from your backend. It is called before every request, so cache the token
   * and renew it shortly before it expires.
   */
  token?: (() => string | Promise<string>) | undefined;
  /** Full access to every space. Only for your backend; never send it to a browser. */
  serverKey?: string | undefined;
  /** Replaces the global `fetch`. */
  fetch?: ((request: Request) => Promise<Response>) | undefined;
}

export type Roomtree = Client<paths>;

/**
 * Creates a client for one service. A call returns `{ data }` or `{ error }`, where `error` is a
 * problem with a stable `code`. It throws only when there is no response.
 */
export function createRoomtree(options: RoomtreeOptions): Roomtree {
  const { baseUrl, token, serverKey, fetch } = options;
  const client = createClient<paths>({ baseUrl, ...(fetch && { fetch }) });
  client.use({
    async onRequest({ request }) {
      if (token) request.headers.set('authorization', `Bearer ${await token()}`);
      if (serverKey) request.headers.set('x-roomtree-key', serverKey);
      return request;
    },
  });
  return client;
}
