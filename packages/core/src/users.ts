import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Database, Db } from './db.js';
import { CoreError } from './errors.js';
import { lockEvents } from './events.js';
import { events, memberships, now, users } from './schema.js';

export interface User {
  id: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  disabled: boolean;
}

export interface UserInput {
  name: string;
  email?: string | null | undefined;
  avatarUrl?: string | null | undefined;
  /** Omit it to keep the current state. */
  disabled?: boolean | undefined;
}

const userFields = {
  id: users.id,
  name: users.name,
  email: users.email,
  avatarUrl: users.avatarUrl,
  disabled: sql<boolean>`${users.disabledAt} is not null`,
};

/**
 * Creates a user, replaces the profile or restores an erased user. An omitted `email` or
 * `avatarUrl` is cleared, but only an explicit `disabled` blocks or unblocks.
 */
export async function putUser(db: Db, id: string, input: UserInput): Promise<User> {
  const values = {
    name: input.name,
    email: input.email ?? null,
    avatarUrl: input.avatarUrl ?? null,
    // Drizzle leaves out a column whose value is `undefined`.
    disabledAt: input.disabled === undefined ? undefined : input.disabled ? now : null,
    profileUpdatedAt: now,
  };
  const [user] = await db
    .insert(users)
    .values({ id, ...values })
    .onConflictDoUpdate({ target: users.id, set: { ...values, deletedAt: null } })
    .returning(userFields);
  return user as User;
}

export async function getUser(db: Db, id: string): Promise<User> {
  const [user] = await db
    .select(userFields)
    .from(users)
    .where(and(eq(users.id, id), isNull(users.deletedAt)));
  if (!user) throw new CoreError('user_not_found');
  return user;
}

/** Erases the profile and memberships. The ID stays, so old tokens cannot recreate the user. */
export async function deleteUser(db: Database, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const deleted = await tx
      .update(users)
      .set({ name: '', email: null, avatarUrl: null, disabledAt: null, deletedAt: now })
      .where(and(eq(users.id, id), isNull(users.deletedAt)));
    if (!deleted.rowCount) throw new CoreError('user_not_found');
    await tx
      .update(memberships)
      .set({ role: null, updatedAt: now })
      .where(eq(memberships.userId, id));
    await lockEvents(tx);
    await tx.insert(events).values({ type: 'user.deleted', payload: { userId: id } });
  });
}
