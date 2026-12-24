import type { Client } from 'openapi-fetch';
import { createTypedClient, type RoomtreeOptions } from './client.js';
import type { paths } from './schema.js';

export type { RoomtreeOptions } from './client.js';
export type { Member, Problem, paths, Room, Service, User } from './schema.js';

export type Roomtree = Client<paths>;

/**
 * Creates a client for one service. A call returns `{ data }` or `{ error }`, where `error` is a
 * problem with a stable `code`. It throws when there is no complete, valid response, or when
 * `token` throws.
 * A redirect, or a response that something other than Roomtree sent, such as a proxy, becomes an
 * `error` with the code `unexpected_response`. A redirect usually means that `baseUrl` is wrong,
 * for example `http` instead of `https`.
 */
export function createRoomtree(options: RoomtreeOptions): Roomtree {
  return createTypedClient<paths>(options);
}
