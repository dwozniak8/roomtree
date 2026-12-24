import type { Client } from 'openapi-fetch';
import type { paths } from './chat-schema.js';
import { createTypedClient, type RoomtreeOptions } from './client.js';

export type {
  Attachment,
  Member,
  Message,
  Problem,
  paths,
  Room,
  UnreadRoom,
  User,
} from './chat-schema.js';
export type { RoomtreeOptions } from './client.js';

export type Chat = Client<paths>;

/** Creates a client for `chat`. It behaves like the one of `createRoomtree`. */
export function createChat(options: RoomtreeOptions): Chat {
  return createTypedClient<paths>(options);
}
