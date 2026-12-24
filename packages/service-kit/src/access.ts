import { randomUUID } from 'node:crypto';
import {
  type Actor,
  accessibleRooms,
  authorize,
  CoreError,
  type Db,
  type Role,
  type RoomAccess,
  usersWithAccess,
} from '@roomtree/core';
import { z } from 'zod';
import { type ErrorCode, HttpError } from './errors.js';

/**
 * For a caller who asked for a thing in a room: a room that is missing or hidden must not be
 * mentioned, so the answer is that there is no such thing.
 */
export function hideRoom(error: unknown, code: ErrorCode): unknown {
  return error instanceof CoreError && error.code === 'room_not_found'
    ? new HttpError(code)
    : error;
}

/**
 * The room that core is asked about when there is no thing with an ID. Without this question, or
 * with one about a room that does not exist, the answer would come sooner, and the time would tell
 * which things are hidden. The space of a person exists for sure.
 */
const roomForMissing = (actor: Actor) => (actor.kind === 'user' ? actor.spaceId : randomUUID());

/**
 * Checks the role in the room of a thing. A thing that does not exist has no `roomId`, and looks
 * like one without access: both give the error `code`. After a wait, pass `authorizeAgain`.
 */
export async function authorizeThing(
  core: Db,
  actor: Actor,
  roomId: string | undefined,
  minimum: Role,
  code: ErrorCode,
  check = authorize,
): Promise<RoomAccess> {
  try {
    if (roomId !== undefined) return await check(core, actor, roomId, minimum);
    await check(core, actor, roomForMissing(actor), 'viewer');
    throw new HttpError(code);
  } catch (error) {
    throw hideRoom(error, code);
  }
}

/**
 * Checks access once more, after a request has waited. Unlike at the start of a request, this also
 * has to notice a person who was disabled or deleted in the meantime.
 */
export async function authorizeAgain(
  core: Db,
  actor: Actor,
  roomId: string,
  minimum: Role,
): Promise<RoomAccess> {
  if (actor.kind === 'user' && !(await usersWithAccess(core, roomId, [actor.userId])).length) {
    throw new CoreError('room_not_found');
  }
  return authorize(core, actor, roomId, minimum);
}

/**
 * The IDs of those things that exist and are in a room that the actor can read, in the order of
 * `ids`. `locate` gets only valid IDs. Load the things afterwards: how long that takes must not
 * tell what is hidden.
 */
export async function findReadable(
  core: Db,
  actor: Actor,
  ids: string[],
  locate: (ids: string[]) => Promise<{ id: string; roomId: string }[]>,
): Promise<string[]> {
  const valid = ids.filter((id) => z.guid().safeParse(id).success).map((id) => id.toLowerCase());
  const unique = [...new Set(valid)];
  if (!unique.length) return [];
  const located = new Map((await locate(unique)).map(({ id, roomId }) => [id, roomId]));
  const roomIds = unique.map((id) => located.get(id) ?? roomForMissing(actor));
  const readable = new Set<string | undefined>(await accessibleRooms(core, actor, roomIds));
  return unique.filter((id) => readable.has(located.get(id)));
}
