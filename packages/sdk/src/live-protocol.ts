import type { Message, UnreadRoom } from './chat-schema.js';

/** What chat sends over a live connection. A test compares this with the schemas of chat. */
export type ServerMessage =
  | { type: 'authenticated'; expiresAt: string; expiresIn: number }
  | { type: 'opened'; roomId: string; lastNumber: number }
  | { type: 'refused'; roomId: string; code: 'room_not_found' | 'too_many_open_rooms' }
  | { type: 'change'; roomId: string; number: number; message: Message }
  | ({ type: 'unread' } & UnreadRoom)
  | { type: 'closed'; roomId: string }
  | { type: 'resync'; roomId: string | null }
  | { type: 'pong' };

export type ClientMessage =
  | { type: 'authenticate'; token: string }
  | { type: 'open'; roomId: string }
  | { type: 'close'; roomId: string }
  | { type: 'ping' };
