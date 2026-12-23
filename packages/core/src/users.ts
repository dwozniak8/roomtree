import { type Db, type Pool, withTransaction } from './db.js';
import { CoreError } from './errors.js';
import { lockEvents } from './events.js';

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
  disabled?: boolean | undefined;
}

const USER_COLUMNS = `id, name, email, avatar_url as "avatarUrl",
  disabled_at is not null as disabled`;

/** Creates, replaces or restores a user. Omitted optional fields are cleared. */
export async function putUser(db: Db, id: string, input: UserInput): Promise<User> {
  const { rows } = await db.query<User>(
    `insert into users (id, name, email, avatar_url, disabled_at, profile_updated_at)
     values ($1, $2, $3, $4, case when $5 then clock_timestamp() end, clock_timestamp())
     on conflict (id) do update set
       name = excluded.name,
       email = excluded.email,
       avatar_url = excluded.avatar_url,
       disabled_at = excluded.disabled_at,
       profile_updated_at = excluded.profile_updated_at,
       deleted_at = null
     returning ${USER_COLUMNS}`,
    [id, input.name, input.email ?? null, input.avatarUrl ?? null, input.disabled ?? false],
  );
  return rows[0] as User;
}

export async function getUser(db: Db, id: string): Promise<User> {
  const { rows } = await db.query<User>(
    `select ${USER_COLUMNS} from users where id = $1 and deleted_at is null`,
    [id],
  );
  if (!rows[0]) throw new CoreError('user_not_found');
  return rows[0];
}

/** Erases the profile and memberships. The ID stays, so old tokens cannot recreate the user. */
export async function deleteUser(pool: Pool, id: string): Promise<void> {
  await withTransaction(pool, async (tx) => {
    const { rowCount } = await tx.query(
      `update users set name = '', email = null, avatar_url = null, disabled_at = null,
         deleted_at = clock_timestamp()
       where id = $1 and deleted_at is null`,
      [id],
    );
    if (!rowCount) throw new CoreError('user_not_found');
    await tx.query(
      'update memberships set role = null, updated_at = clock_timestamp() where user_id = $1',
      [id],
    );
    await lockEvents(tx);
    await tx.query(
      `insert into events (type, payload)
       values ('user.deleted', jsonb_build_object('userId', $1::text))`,
      [id],
    );
  });
}
