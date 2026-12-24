import { ERRORS, type ErrorCode } from '@roomtree/service-kit';
import { z } from 'zod';
import { messageSchema, unreadSchema } from '../bodies.js';

// `docs/api/chat-live.yaml` is generated from these schemas. After a change, run `pnpm generate`.

const roomId = z.uuid().toLowerCase();

/** Every message of a client is checked with this. A new kind needs only a new entry. */
export const clientMessages = {
  authenticate: z
    .strictObject({ type: z.literal('authenticate'), token: z.string().min(1) })
    .describe(
      'A user token, first and again before it expires. A newer token must be for the same person and space',
    ),
  open: z
    .strictObject({ type: z.literal('open'), roomId })
    .describe('Receive the changes of a room from now on. The answer is `opened` or `refused`'),
  close: z.strictObject({ type: z.literal('close'), roomId }).describe('Stop receiving them'),
  ping: z
    .strictObject({ type: z.literal('ping') })
    .describe('Asks for a `pong`, for clients that cannot see the pings of the WebSocket protocol'),
};

export const clientMessage = z.discriminatedUnion('type', [
  clientMessages.authenticate,
  clientMessages.open,
  clientMessages.close,
  clientMessages.ping,
]);
export type ClientMessage = z.infer<typeof clientMessage>;

const { roomId: room } = messageSchema.shape;

/** Clients must ignore a type that they do not know: later versions send more. */
export const serverMessages = {
  authenticated: z
    .object({
      type: z.literal('authenticated'),
      expiresAt: z.iso.datetime(),
      expiresIn: z.number().describe('Seconds, for clients whose clock is wrong'),
    })
    .describe('The token is accepted'),
  opened: z
    .object({
      type: z.literal('opened'),
      roomId: room,
      lastNumber: z
        .int()
        .describe(
          'Every later change follows as a `change`. If it is lower than what you knew when you asked, a backup was restored: drop the room and open it again',
        ),
    })
    .describe('The room is open'),
  refused: z
    .object({
      type: z.literal('refused'),
      roomId: room,
      code: z.enum(['room_not_found', 'too_many_open_rooms']),
    })
    .describe('The room cannot be opened'),
  change: z
    .object({
      type: z.literal('change'),
      roomId: room,
      number: z.int().describe('Follows the number of the change before it'),
      message: messageSchema,
    })
    .describe(
      'A message was sent, edited or deleted, or its thread changed. It has its current state, whose `changeNumber` can already be higher than `number`',
    ),
  unread: z
    .object({ type: z.literal('unread'), ...unreadSchema.shape })
    .describe(
      'What the person has not read in a room they follow, open or not. Zero also means that they do not follow it any more',
    ),
  closed: z
    .object({ type: z.literal('closed'), roomId: room })
    .describe(
      'The room was deleted, or the person has lost access to it. A person who is disabled can still get this for an open room',
    ),
  resync: z
    .object({
      type: z.literal('resync'),
      roomId: room.nullable().describe('Null for all rooms and the unread counts'),
    })
    .describe(
      'Changes may be missing. Ask for them with `changedAfter`. It says nothing about the room, and also reaches a person who was just disabled',
    ),
  pong: z.object({ type: z.literal('pong') }).describe('The answer to `ping`'),
};
export type ServerMessage = {
  [Type in keyof typeof serverMessages]: z.infer<(typeof serverMessages)[Type]>;
}[keyof typeof serverMessages];

/** Why the server ends a connection. The reason is the name of the error. */
export const CLOSE_CODES = {
  1009: 'A message has more than 16 KB',
  1012: 'The service is restarting; connect again after a random delay',
  1013: 'The service is busy, or a dependency is unavailable; connect again after a random delay',
  4400: 'A message does not match the protocol',
  4401: 'The token is missing, invalid or expired',
  4403: 'The user is disabled or deleted, or the token names another user or space',
  4408: 'The client reads too slowly; connect again and catch up',
};
export type CloseCode = keyof typeof CLOSE_CODES;
export type CloseReason = ErrorCode | 'restarting' | 'too_slow' | 'different_identity';

/** The close code for an error while a token is checked. */
export function closeCodeOf(code: ErrorCode): CloseCode {
  const { status } = ERRORS[code];
  if (status >= 500) return 1013;
  return status === 403 ? 4403 : 4401;
}
