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

const MAX_ATTACHMENTS = 20;
const MAX_IDS = 100;

/**
 * An address loses the parts `.` and `..`, so nothing could be done with such a thing. Unpaired
 * surrogates are not text: PostgreSQL gets another character instead, the same for all of them.
 */
const isUsableId = (id: string) => id !== '.' && id !== '..' && id.isWellFormed();

/**
 * A service that returns it uses only `shape`, without the check of the ID, and gives it an `id`
 * with `meta`, so that only its document has it.
 */
export const attachment = z
  .strictObject({
    type: z
      .string()
      .max(100)
      .regex(/^[a-z0-9-]+\.[a-z0-9-]+$/, 'Must be a service and a kind, such as drive.file')
      .describe('The service and the kind of thing, such as `drive.file`'),
    id: z.string().min(1).max(255),
  })
  .refine(({ id }) => isUsableId(id), {
    path: ['id'],
    message: 'Must be valid Unicode, and not . or ..',
  });

type Reference = z.infer<typeof attachment>;

/** The case of a UUID means nothing, but it may in an ID of another application. */
export function normalizeAttachment({ type, id }: Reference): Reference {
  return { type, id: z.guid().safeParse(id).success ? id.toLowerCase() : id };
}

/** A type contains no space, so two different references never look the same. */
function keyOf(reference: Reference): string {
  const { type, id } = normalizeAttachment(reference);
  return `${type} ${id}`;
}

function areDifferent(list: Reference[]): boolean {
  return new Set(list.map(keyOf)).size === list.length;
}

/**
 * References to things in other services. Only their format is checked: not whether the type is
 * known, the thing exists or anyone may see it. The service that owns the thing checks access.
 */
export const attachments = z
  .array(attachment)
  .max(MAX_ATTACHMENTS)
  .refine(areDifferent, 'The same thing is attached twice');

/** For a service that has a limit of its own. */
export const anyAttachments = z
  .array(attachment)
  .refine(areDifferent, 'The same thing is attached twice');

/** For loading things by ID. What is missing or inaccessible is left out of the response. */
export const idsQuery = z.strictObject({
  ids: z
    .string()
    .min(1)
    .refine((ids) => ids.split(',').length <= MAX_IDS, `At most ${MAX_IDS} IDs`)
    .describe(`Up to ${MAX_IDS} IDs, separated by commas`),
});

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
