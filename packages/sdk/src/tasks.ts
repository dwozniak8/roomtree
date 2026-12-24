import type { Client } from 'openapi-fetch';
import { createTypedClient, type RoomtreeOptions } from './client.js';
import type { paths } from './tasks-schema.js';

export type { RoomtreeOptions } from './client.js';
export type { Attachment, Member, Problem, paths, Room, Task, User } from './tasks-schema.js';

export type Tasks = Client<paths>;

/** Creates a client for `tasks`. It behaves like the one of `createRoomtree`. */
export function createTasks(options: RoomtreeOptions): Tasks {
  return createTypedClient<paths>(options);
}
