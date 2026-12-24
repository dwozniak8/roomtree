import { type Actor, accessibleRooms, CoreError, type Db } from '@roomtree/core';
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
 * Those of the things that exist and are in a room that the actor can read, in the order of `ids`.
 * `load` gets only valid IDs.
 */
export async function findReadable<Thing extends { id: string; roomId: string }>(
  core: Db,
  actor: Actor,
  ids: string[],
  load: (ids: string[]) => Promise<Thing[]>,
): Promise<Thing[]> {
  const things = await load(ids.filter((id) => z.guid().safeParse(id).success));
  const roomIds = [...new Set(things.map(({ roomId }) => roomId))];
  const readable = new Set(await accessibleRooms(core, actor, roomIds));
  const found = new Map(
    things.filter(({ roomId }) => readable.has(roomId)).map((thing) => [thing.id, thing]),
  );
  return [...new Set(ids.map((id) => id.toLowerCase()))].flatMap((id) => found.get(id) ?? []);
}
