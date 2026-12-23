import { DEFAULT_LIMIT, MAX_LIMIT, type Page, type Room } from '@roomtree/core';
import { z } from 'zod';

export const userId = z.string().min(1).max(255);
export const externalId = z.string().min(1).max(255);
export const name = z.string().min(1).max(255);
export const email = z.string().min(1).max(320);
export const avatarUrl = z.string().min(1).max(2048);
export const role = z.enum(['viewer', 'member', 'admin']);
/** `core` checks the size, because the limit is in bytes. */
export const metadata = z.record(z.string(), z.unknown());

export const roomParams = z.object({ id: z.string() });
export const userParams = z.object({ userId });

// Strict, like the bodies: a misspelled filter must not return everything.
export const pageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().min(1).optional(),
});

export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const noContent = z.undefined().describe('Done');

export const roomSchema = z
  .object({
    id: z.uuid(),
    parentId: z.uuid().nullable(),
    spaceId: z.uuid(),
    type: z.enum(['space', 'room', 'thread']),
    name: z.string(),
    isPrivate: z.boolean(),
    externalId: z.string().nullable(),
    metadata,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    role: role.nullable(),
  })
  .meta({ id: 'Room' });

export const memberSchema = z
  .object({
    userId: z.string(),
    name: z.string(),
    avatarUrl: z.string().nullable(),
    email: z.string().nullable().optional(),
    role,
    directRole: role.nullable(),
  })
  .meta({ id: 'Member' });

export const userSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    disabled: z.boolean(),
  })
  .meta({ id: 'User' });

export function toRoomBody(room: Room): z.infer<typeof roomSchema> {
  return {
    ...room,
    createdAt: room.createdAt.toISOString(),
    updatedAt: room.updatedAt.toISOString(),
  };
}

export function toRoomPage(page: Page<Room>) {
  return { items: page.items.map(toRoomBody), nextCursor: page.nextCursor };
}
