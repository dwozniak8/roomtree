# Roomtree Core Implementation Plan (1A)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@roomtree/core`, the library that stores users and the room tree, resolves permissions, and records events for every Roomtree service.

**Architecture:** Plain functions over PostgreSQL, with no HTTP and no ORM. Each room stores its full path and an access root (its nearest private ancestor or itself, otherwise the space), so one SQL function resolves a role at any depth. Structural changes are serialized by locking the space row.

**Tech Stack:** TypeScript, Node.js 24, PostgreSQL, `pg`, `uuid`, Vitest, fast-check, Testcontainers, Biome, pnpm.

**Spec:** [Foundation design](../specs/2026-12-23-roomtree-foundation-design.md)

> **Superseded in part (2026-12-23):** the database layer now uses Drizzle, and migrations run as a separate deployment step instead of in every service. The code of `db.ts`, `migrate.ts`, `migrations/` and all queries below is historical; behavior and tests still apply. Plan 1B must call `getSchemaState` at startup, never `migrate`.

## Where this fits

Stage 1 is split into three plans. Each one ends with working, tested software, and the next is written against the code the previous one produced.

| Plan | Delivers | Spec sections |
|---|---|---|
| **1A (this one)** | `@roomtree/core` | 4.1 and 4.3 (rules on verified claims), 5, 6, 8 (storage), 9, 11 |
| 1B | `@roomtree/service-kit` and the `dashboard` container | 4.1 (JWT verification), 4.2, 7, 8 (heartbeat loop), 10, 12, 15 |
| 1C | SDK, integration guide, Docker Compose, CI, open source files | 13, 14 (end to end), 15, 16 |

## Global Constraints

- All repository content is in English.
- License: Apache 2.0. Dependencies must have licenses compatible with it.
- Node.js 24 or later; pnpm 10.33.2; exact dependency versions as listed in Task 1.
- Tests use real PostgreSQL in a container, with no database mocks. Docker must be running.
- A missing room and an inaccessible room must be indistinguishable: both raise `room_not_found`.
- Migrations are forward-only. A released migration never changes.
- No secrets in the repository, and no telemetry.
- Every commit after the bootstrap (Task 1) references an issue on the [project board](https://github.com/users/dwozniak8/projects/9).

## Before you start

Work on a branch named `feat/core`. Managing the board needs a one-time permission, granted by the repository owner: `gh auth refresh -s project`.

Before each of Tasks 2-6, create its issue with the task's title and goal, add it to the board, and keep the number for the commit:

```bash
URL=$(gh issue create -R dwozniak8/roomtree --title "<task title>" --body "<task goal>")
gh project item-add 9 --owner dwozniak8 --url "$URL"
ISSUE=${URL##*/}
```

If a matching issue already exists, use its number instead. Shell variables may not survive between commands, so set `ISSUE` again in the command that commits.

## File Structure

| File in `packages/core/` | Responsibility |
|---|---|
| `src/db.ts` | connection pool, transactions, pagination |
| `src/errors.ts` | `CoreError` and its codes |
| `src/migrate.ts`, `src/migrations/` | schema and migration runner |
| `src/events.ts` | event ordering and the consumer |
| `src/users.ts` | user profiles |
| `src/access.ts` | actors, roles, authorization, space locks |
| `src/members.ts` | memberships |
| `src/rooms.ts` | spaces and rooms |
| `src/identity.ts` | verified token claims to actor |
| `src/services.ts` | service registry |
| `src/index.ts` | public API |

---

### Task 1: Workspace and database schema

**Goal:** Set up the monorepo and create the `core` schema safely, even when several services start at once.

**Files:**
- Create: root and package configuration (Step 1)
- Create: `packages/core/src/{db,errors,migrate}.ts`, `packages/core/src/migrations/{index,0001-init}.ts`
- Test: `packages/core/test/migrate.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `createPool(url): Pool`, `withTransaction(pool, run)`, `pageLimit(page)`, `toPage(rows, limit, key)`, types `Db`, `Pool`, `Page<T>`, `PageRequest`; `CoreError` with `code`, `hasPgCode(error, code)`; `migrate(pool): Promise<{ applied: number[]; schemaIsNewer: boolean }>`; SQL function `effective_role(user, path, access_root)`; test helpers `emptyDatabase()` and `migratedPool()`.

- [ ] **Step 1: Create the configuration**

Create `package.json`:

```json
{
  "name": "roomtree",
  "private": true,
  "license": "Apache-2.0",
  "type": "module",
  "packageManager": "pnpm@10.33.2",
  "engines": {
    "node": ">=24"
  },
  "scripts": {
    "build": "pnpm -r build",
    "check": "biome check .",
    "fix": "biome check --write .",
    "test": "pnpm -r test",
    "typecheck": "pnpm -r typecheck"
  },
  "devDependencies": {
    "@biomejs/biome": "2.6.12",
    "@types/node": "24.19.5",
    "typescript": "7.1.2",
    "vitest": "5.1.2"
  }
}
```

Create `pnpm-workspace.yaml`:

```yaml
packages:
  - packages/*
  - apps/*
# Optional native addons and postinstall scripts of test-only dependencies.
ignoredBuiltDependencies:
  - cpu-features
  - protobufjs
  - ssh2
```

Create `.gitignore`:

```text
node_modules/
dist/
coverage/
*.tsbuildinfo
.env
.env.*
!.env.example
```

Create `biome.json`:

```json
{
  "files": { "includes": ["**", "!**/dist", "!**/*.md", "!.claude"] },
  "formatter": { "indentStyle": "space", "lineWidth": 100 },
  "javascript": { "formatter": { "quoteStyle": "single" } }
}
```

Create `tsconfig.base.json`:

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2024"],
    "types": ["node"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "declaration": true,
    "sourceMap": true,
    "skipLibCheck": true
  }
}
```

Create `packages/core/package.json`:

```json
{
  "name": "@roomtree/core",
  "version": "0.0.0",
  "description": "Users, rooms, permissions and events shared by all Roomtree services",
  "license": "Apache-2.0",
  "type": "module",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "files": [
    "dist"
  ],
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "test": "vitest run",
    "typecheck": "tsc -p tsconfig.json"
  },
  "dependencies": {
    "pg": "8.23.1",
    "uuid": "14.0.3"
  },
  "devDependencies": {
    "@testcontainers/postgresql": "12.2.3",
    "@types/pg": "8.23.1",
    "fast-check": "5.0.1"
  }
}
```

Create `packages/core/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "noEmit": true },
  "include": ["src", "test", "vitest.config.ts"]
}
```

Create `packages/core/tsconfig.build.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

Create `packages/core/vitest.config.ts`:

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/global-setup.ts',
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
```

Create `packages/core/test/global-setup.ts`:

```ts
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
}

export default async function setup(project: TestProject) {
  const container = await new PostgreSqlContainer('postgres:17-alpine').start();
  project.provide('postgresUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
```

Run: `pnpm install`
Expected: it finishes without errors and creates `pnpm-lock.yaml`.

- [ ] **Step 2: Write the failing test**

Create `packages/core/test/helpers.ts`:

```ts
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { createPool, type Pool } from '../src/db.js';
import { migrate } from '../src/migrate.js';

/** Creates an empty database on the shared test server and returns its URL. */
export async function emptyDatabase(): Promise<string> {
  const base = inject('postgresUrl');
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function migratedPool(): Promise<Pool> {
  const pool = createPool(await emptyDatabase());
  await migrate(pool);
  return pool;
}
```

Create `packages/core/test/migrate.test.ts`:

```ts
import { expect, test } from 'vitest';
import { createPool } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { migrations } from '../src/migrations/index.js';
import { emptyDatabase } from './helpers.js';

test('concurrent starts apply each migration once', async () => {
  const pool = createPool(await emptyDatabase());
  const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
  expect(results.flatMap((result) => result.applied)).toEqual(migrations.map((m) => m.id));
  await pool.end();
});

test('an older version accepts a newer schema and reports it', async () => {
  const pool = createPool(await emptyDatabase());
  const next = { id: 9999, name: 'future', sql: 'create table future (id integer)' };
  await migrate(pool, [...migrations, next]);
  expect(await migrate(pool)).toEqual({ applied: [], schemaIsNewer: true });
  await pool.end();
});

test('a failing migration leaves nothing behind', async () => {
  const pool = createPool(await emptyDatabase());
  const broken = { id: 1, name: 'broken', sql: 'create table half (id integer); select nope;' };
  await expect(migrate(pool, [broken])).rejects.toThrow();
  const { rows } = await pool.query("select to_regclass('half') as half");
  expect(rows[0].half).toBeNull();
  await pool.end();
});
```

- [ ] **Step 3: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/core exec vitest run test/migrate.test.ts`
Expected: FAIL, because `../src/db.js` does not exist. The first run also downloads the PostgreSQL image.

- [ ] **Step 4: Implement**

Create `packages/core/src/errors.ts`:

```ts
export type CoreErrorCode =
  | 'contains_private_rooms'
  | 'external_id_conflict'
  | 'external_id_not_allowed'
  | 'insufficient_role'
  | 'membership_not_found'
  | 'metadata_too_large'
  | 'room_not_found'
  | 'service_not_found'
  | 'space_cannot_be_private'
  | 'token_room_not_found'
  | 'user_deleted'
  | 'user_disabled'
  | 'user_not_found'
  | 'user_not_in_space';

/** An expected failure. Callers map `code` to a response; `core` knows nothing about HTTP. */
export class CoreError extends Error {
  readonly code: CoreErrorCode;

  constructor(code: CoreErrorCode) {
    super(code);
    this.name = 'CoreError';
    this.code = code;
  }
}

export function hasPgCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export const UNIQUE_VIOLATION = '23505';
export const FOREIGN_KEY_VIOLATION = '23503';
```

Create `packages/core/src/db.ts`:

```ts
import pg from 'pg';

export type Pool = pg.Pool;
/** A pool or a client inside a transaction. */
export type Db = pg.Pool | pg.PoolClient;

export function createPool(connectionString: string): Pool {
  const pool = new pg.Pool({ connectionString });
  // Without a listener, an error on an idle connection would crash the process.
  pool.on('error', () => {});
  return pool;
}

export async function withTransaction<T>(
  pool: Pool,
  run: (tx: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const tx = await pool.connect();
  let broken: Error | undefined;
  try {
    await tx.query('begin');
    const result = await run(tx);
    await tx.query('commit');
    return result;
  } catch (error) {
    await tx.query('rollback').catch((rollbackError: Error) => {
      broken = rollbackError;
    });
    throw error;
  } finally {
    tx.release(broken);
  }
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageRequest {
  limit?: number | undefined;
  cursor?: string | undefined;
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export function pageLimit(page: PageRequest): number {
  return Math.min(Math.max(page.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
}

/** Expects one row more than `limit`, which tells whether there is a next page. */
export function toPage<T>(rows: T[], limit: number, key: (row: T) => string): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? key(last) : null };
}
```

Create `packages/core/src/migrations/0001-init.ts`:

```ts
export const init = `
create type room_type as enum ('space', 'room', 'thread');
-- Declared from weakest to strongest: max(role) relies on this order.
create type room_role as enum ('viewer', 'member', 'admin');

create table users (
  id text primary key,
  name text not null,
  email text,
  avatar_url text,
  profile_updated_at timestamptz not null,
  disabled_at timestamptz,
  deleted_at timestamptz
);

create table rooms (
  id uuid primary key,
  parent_id uuid references rooms (id),
  space_id uuid not null references rooms (id),
  path uuid[] not null,
  access_root_id uuid not null references rooms (id),
  type room_type not null,
  name text not null,
  is_private boolean not null default false,
  external_id text unique,
  metadata jsonb not null default '{}',
  created_by text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  check ((type = 'space') = (parent_id is null)),
  check (type <> 'space' or not is_private)
);
create index rooms_parent on rooms (parent_id, id);
create index rooms_space on rooms (space_id);
create index rooms_access_root on rooms (access_root_id);
create index rooms_path on rooms using gin (path);

create table memberships (
  room_id uuid not null references rooms (id) on delete cascade,
  user_id text not null references users (id),
  -- Null after removal: updated_at then stops older tokens from restoring access.
  role room_role,
  updated_at timestamptz not null,
  primary key (room_id, user_id)
);
create index memberships_user on memberships (user_id);

create table deleted_rooms (
  id uuid primary key,
  external_id text,
  deleted_at timestamptz not null
);
create index deleted_rooms_external on deleted_rooms (external_id);

create table events (
  id bigint generated always as identity primary key,
  type text not null,
  payload jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);

create table event_cursors (
  service text primary key,
  last_event_id bigint not null
);

create table services (
  name text primary key,
  public_url text not null,
  version text not null,
  last_seen_at timestamptz not null
);

-- Highest role on the part of the path that starts at the access root.
create function effective_role(p_user text, p_path uuid[], p_access_root uuid)
returns room_role language sql stable as $$
  select max(m.role)
  from memberships m
  where m.user_id = p_user
    and m.room_id = any (p_path[array_position(p_path, p_access_root):])
$$;
`;
```

Create `packages/core/src/migrations/index.ts`:

```ts
import { init } from './0001-init.js';

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

/** Append only. A released migration must never change. */
export const migrations: readonly Migration[] = [{ id: 1, name: 'init', sql: init }];
```

Create `packages/core/src/migrate.ts`:

```ts
import { type Pool, withTransaction } from './db.js';
import { type Migration, migrations } from './migrations/index.js';

const MIGRATION_LOCK = 7_266_001;

export interface MigrationResult {
  applied: number[];
  /** True when a newer version of Roomtree has already migrated this database. */
  schemaIsNewer: boolean;
}

export function migrate(
  pool: Pool,
  known: readonly Migration[] = migrations,
): Promise<MigrationResult> {
  return withTransaction(pool, async (tx) => {
    await tx.query('select pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await tx.query(`create table if not exists core_migrations (
      id integer primary key,
      name text not null,
      applied_at timestamptz not null default now()
    )`);
    const { rows } = await tx.query<{ id: number }>('select id from core_migrations');
    const done = new Set(rows.map((row) => row.id));
    const applied: number[] = [];
    for (const migration of known) {
      if (done.has(migration.id)) continue;
      await tx.query(migration.sql);
      await tx.query('insert into core_migrations (id, name) values ($1, $2)', [
        migration.id,
        migration.name,
      ]);
      applied.push(migration.id);
    }
    const newest = Math.max(0, ...known.map((migration) => migration.id));
    return { applied, schemaIsNewer: [...done].some((id) => id > newest) };
  });
}
```

- [ ] **Step 5: Run the test**

Run: `pnpm --filter @roomtree/core exec vitest run test/migrate.test.ts`
Expected: 3 tests pass.

- [ ] **Step 6: Check everything and commit**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: no lint or type errors, and all tests pass. If only formatting fails, run `pnpm fix`.

```bash
git add package.json pnpm-workspace.yaml pnpm-lock.yaml .gitignore biome.json tsconfig.base.json packages/core
git commit -m "feat(core): add workspace and database schema

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

### Task 2: Users and events

**Goal:** Store user profiles, and let services clean up after deletions without ever missing an event.

**Files:**
- Create: `packages/core/src/{events,users}.ts`
- Test: `packages/core/test/{users,events}.test.ts`

**Interfaces:**
- Consumes: `withTransaction`, `CoreError`, `Db`, `Pool`, `migratedPool()` from Task 1.
- Produces: `lockEvents(tx)`, `registerConsumer(db, service)`, `consumeEvents(pool, service, handle, batchSize?): Promise<number>`, type `CoreEvent`; `putUser(db, id, input): Promise<User>`, `getUser(db, id)`, `deleteUser(pool, id)`.

- [ ] **Step 1: Write the failing tests**

Create `packages/core/test/users.test.ts`:

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { deleteUser, getUser, putUser } from '../src/users.js';
import { migratedPool } from './helpers.js';

let pool: Pool;
beforeAll(async () => {
  pool = await migratedPool();
});
afterAll(() => pool.end());

test('creates and replaces a user', async () => {
  await putUser(pool, 'anna', { name: 'Anna', email: 'anna@example.com' });
  await putUser(pool, 'anna', { name: 'Anna K', disabled: true });
  expect(await getUser(pool, 'anna')).toEqual({
    id: 'anna',
    name: 'Anna K',
    email: null,
    avatarUrl: null,
    disabled: true,
  });
});

test('deleting erases personal data, keeps the ID and can be undone', async () => {
  await putUser(pool, 'ben', { name: 'Ben', email: 'ben@example.com' });
  await deleteUser(pool, 'ben');
  await expect(getUser(pool, 'ben')).rejects.toMatchObject({ code: 'user_not_found' });
  await expect(deleteUser(pool, 'ben')).rejects.toMatchObject({ code: 'user_not_found' });
  const { rows } = await pool.query("select name, email from users where id = 'ben'");
  expect(rows).toEqual([{ name: '', email: null }]);
  const events = await pool.query("select payload from events where type = 'user.deleted'");
  expect(events.rows).toEqual([{ payload: { userId: 'ben' } }]);
  await putUser(pool, 'ben', { name: 'Ben again' });
  expect((await getUser(pool, 'ben')).name).toBe('Ben again');
});
```

Create `packages/core/test/events.test.ts`:

```ts
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { type CoreEvent, consumeEvents, registerConsumer } from '../src/events.js';
import { deleteUser, putUser } from '../src/users.js';
import { migratedPool } from './helpers.js';

let pool: Pool;
beforeEach(async () => {
  pool = await migratedPool();
});
afterEach(() => pool.end());

async function deleteUsers(...ids: string[]) {
  for (const id of ids) {
    await putUser(pool, id, { name: id });
    await deleteUser(pool, id);
  }
}

function collector() {
  const seen: string[] = [];
  const handle = async (event: CoreEvent) => {
    if (event.type === 'user.deleted') seen.push(event.payload.userId);
  };
  return { seen, handle };
}

test('a new consumer skips old events and then reads in order', async () => {
  await deleteUsers('old');
  await registerConsumer(pool, 'chat');
  await deleteUsers('a', 'b');
  await registerConsumer(pool, 'chat');
  const { seen, handle } = collector();
  expect(await consumeEvents(pool, 'chat', handle)).toBe(2);
  expect(await consumeEvents(pool, 'chat', handle)).toBe(0);
  expect(seen).toEqual(['a', 'b']);
});

test('a failure keeps earlier progress and retries the failed event', async () => {
  await registerConsumer(pool, 'chat');
  await deleteUsers('a', 'b');
  const { seen, handle } = collector();
  const failOnB = async (event: CoreEvent) => {
    if (event.type === 'user.deleted' && event.payload.userId === 'b') throw new Error('boom');
    await handle(event);
  };
  await expect(consumeEvents(pool, 'chat', failOnB)).rejects.toThrow('boom');
  expect(await consumeEvents(pool, 'chat', handle)).toBe(1);
  expect(seen).toEqual(['a', 'b']);
});

test('only one replica works at a time', async () => {
  await registerConsumer(pool, 'chat');
  await deleteUsers('a');
  let nested = -1;
  await consumeEvents(pool, 'chat', async () => {
    nested = await consumeEvents(pool, 'chat', async () => {});
  });
  expect(nested).toBe(0);
});

test('concurrent writers never make a cursor skip an event', async () => {
  await registerConsumer(pool, 'chat');
  const ids = Array.from({ length: 30 }, (_, i) => `u${i}`);
  for (const id of ids) await putUser(pool, id, { name: id });
  const { seen, handle } = collector();
  let writing = true;
  const writes = Promise.all(ids.map((id) => deleteUser(pool, id))).finally(() => {
    writing = false;
  });
  while (writing) await consumeEvents(pool, 'chat', handle, 3);
  await writes;
  while (await consumeEvents(pool, 'chat', handle)) {}
  expect(seen.toSorted()).toEqual(ids.toSorted());
});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `pnpm --filter @roomtree/core exec vitest run test/users.test.ts test/events.test.ts`
Expected: FAIL, because `../src/users.js` and `../src/events.js` do not exist.

- [ ] **Step 3: Implement**

Create `packages/core/src/events.ts`:

```ts
import { type Db, type Pool, withTransaction } from './db.js';

const EVENT_LOCK = 7_266_002;

export type CoreEvent =
  | { id: string; type: 'room.deleted'; payload: { roomId: string; spaceId: string } }
  | { id: string; type: 'user.deleted'; payload: { userId: string } };

/**
 * Makes event IDs follow commit order, so a cursor cannot skip an event.
 * Call it inside a transaction, right before inserting events.
 */
export async function lockEvents(tx: Db): Promise<void> {
  await tx.query('select pg_advisory_xact_lock($1)', [EVENT_LOCK]);
}

/** A new service starts from the latest event: it has no older data to clean up. */
export async function registerConsumer(db: Db, service: string): Promise<void> {
  await db.query(
    `insert into event_cursors (service, last_event_id)
     select $1, coalesce(max(id), 0) from events
     on conflict (service) do nothing`,
    [service],
  );
}

/**
 * Handles the next batch in order and returns how many events were handled.
 * Delivery is at least once, so `handle` must be idempotent. When it throws,
 * earlier progress is kept and the failed event is retried on the next call.
 * Returns 0 when another replica is already working.
 */
export async function consumeEvents(
  pool: Pool,
  service: string,
  handle: (event: CoreEvent) => Promise<void>,
  batchSize = 100,
): Promise<number> {
  const outcome = await withTransaction(pool, async (tx) => {
    const cursor = await tx.query<{ last_event_id: string }>(
      'select last_event_id from event_cursors where service = $1 for update skip locked',
      [service],
    );
    const start = cursor.rows[0]?.last_event_id;
    if (start === undefined) return { handled: 0 };
    const { rows } = await tx.query<CoreEvent>(
      'select id, type, payload from events where id > $1 order by id limit $2',
      [start, batchSize],
    );
    let handled = 0;
    let last = start;
    let failure: { error: unknown } | undefined;
    for (const event of rows) {
      try {
        await handle(event);
      } catch (error) {
        failure = { error };
        break;
      }
      last = event.id;
      handled += 1;
    }
    await tx.query('update event_cursors set last_event_id = $2 where service = $1', [
      service,
      last,
    ]);
    return { handled, failure };
  });
  if (outcome.failure) throw outcome.failure.error;
  return outcome.handled;
}
```

Create `packages/core/src/users.ts`:

```ts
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
```

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @roomtree/core exec vitest run test/users.test.ts test/events.test.ts`
Expected: 6 tests pass.

- [ ] **Step 5: Check everything and commit**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: no lint or type errors, and all tests pass. If only formatting fails, run `pnpm fix`.

```bash
git add packages/core
git commit -m "feat(core): add users and events

Refs #$ISSUE

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

### Task 3: Room tree and memberships

**Goal:** Create and read rooms at any depth with inherited roles, private rooms and member management.

**Files:**
- Create: `packages/core/src/{access,members,rooms}.ts`
- Modify: `packages/core/test/helpers.ts`
- Test: `packages/core/test/{rooms,members}.test.ts`

**Interfaces:**
- Consumes: `putUser` from Task 2; `withTransaction`, `pageLimit`, `toPage`, `CoreError`, `effective_role` from Task 1.
- Produces: `Actor`, `Role`, `authorize(db, actor, roomId, minimum): Promise<RoomAccess>`, `lockSpaceOf(tx, roomId, mode)`; `listMembers`, `putMember(pool, actor, roomId, userId, role)`, `removeMember(db, actor, roomId, userId)`, `writeMembership`, `assertCanAdd`; `insertSpace(db, input): Promise<string | null>`, `createSpace`, `listSpaces`, `getRoom`, `listChildren`, `listEntryRooms`, `createChild(pool, actor, parentId, input)`, type `Room`; test helpers `server`, `as(userId, space)`, `seed(pool, users)`.

- [ ] **Step 1: Write the failing tests**

Replace `packages/core/test/helpers.ts` with:

```ts
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import type { Actor } from '../src/access.js';
import { createPool, type Pool } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { createSpace, type Room } from '../src/rooms.js';
import { putUser } from '../src/users.js';

export const server: Actor = { kind: 'server' };

export function as(userId: string, space: Room): Actor {
  return { kind: 'user', userId, spaceId: space.id };
}

/** Creates an empty database on the shared test server and returns its URL. */
export async function emptyDatabase(): Promise<string> {
  const base = inject('postgresUrl');
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function migratedPool(): Promise<Pool> {
  const pool = createPool(await emptyDatabase());
  await migrate(pool);
  return pool;
}

export async function seed(pool: Pool, users: string[]): Promise<Room> {
  for (const id of users) await putUser(pool, id, { name: id });
  return createSpace(pool, { name: 'Space' });
}
```

Create `packages/core/test/rooms.test.ts`:

```ts
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { putMember } from '../src/members.js';
import {
  createChild,
  createSpace,
  getRoom,
  listChildren,
  listEntryRooms,
  listSpaces,
  type Room,
} from '../src/rooms.js';
import { as, migratedPool, seed, server } from './helpers.js';

let pool: Pool;
let space: Room;
beforeAll(async () => {
  pool = await migratedPool();
  space = await seed(pool, ['ada', 'ben', 'cat', 'out']);
  await putMember(pool, server, space.id, 'ada', 'admin');
  await putMember(pool, server, space.id, 'ben', 'member');
  await putMember(pool, server, space.id, 'cat', 'viewer');
});
afterAll(() => pool.end());

const names = (page: { items: Room[] }) => page.items.map((room) => room.name);

describe('reading', () => {
  test('access is inherited at any depth but never goes up', async () => {
    let room = space;
    for (let depth = 0; depth < 40; depth++) {
      room = await createChild(pool, server, room.id, { name: `d${depth}` });
    }
    expect((await getRoom(pool, as('cat', space), room.id)).role).toBe('viewer');
    await putMember(pool, server, room.id, 'out', 'member');
    const out = as('out', space) as Extract<ReturnType<typeof as>, { kind: 'user' }>;
    const seen = await getRoom(pool, out, room.id);
    expect(seen).toMatchObject({ role: 'member', parentId: null });
    expect(names(await listEntryRooms(pool, out))).toEqual(['d39']);
    await expect(getRoom(pool, out, space.id)).rejects.toMatchObject({ code: 'room_not_found' });
  });

  test('missing, malformed and foreign rooms look the same', async () => {
    const other = await createSpace(pool, { name: 'Other' });
    await putMember(pool, server, other.id, 'ada', 'admin');
    for (const id of [other.id, 'nope', '0193f1c2-0000-7000-8000-000000000000']) {
      await expect(getRoom(pool, as('ada', space), id)).rejects.toMatchObject({
        code: 'room_not_found',
      });
    }
  });

  test('children are paged and hide private rooms', async () => {
    const parent = await createChild(pool, server, space.id, { name: 'paged' });
    for (const name of ['a', 'b', 'c']) await createChild(pool, server, parent.id, { name });
    await createChild(pool, server, parent.id, { name: 'hidden', isPrivate: true });
    const ada = as('ada', space);
    const first = await listChildren(pool, ada, parent.id, { limit: 2 });
    expect(names(first)).toEqual(['a', 'b']);
    const second = await listChildren(pool, ada, parent.id, {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(names(second)).toEqual(['c']);
    expect(second.nextCursor).toBeNull();
    expect(names(await listChildren(pool, server, parent.id))).toContain('hidden');
  });
});

describe('spaces', () => {
  test('external IDs are unique and searchable', async () => {
    await createSpace(pool, { name: 'Acme', externalId: 'acme' });
    await expect(createSpace(pool, { name: 'X', externalId: 'acme' })).rejects.toMatchObject({
      code: 'external_id_conflict',
    });
    expect(names(await listSpaces(pool, { externalId: 'acme' }))).toEqual(['Acme']);
  });
});

describe('creating', () => {
  test('members create rooms and become their admin; viewers cannot', async () => {
    const room = await createChild(pool, as('ben', space), space.id, { name: 'r', type: 'thread' });
    expect(room).toMatchObject({ role: 'admin', type: 'thread', parentId: space.id });
    await expect(
      createChild(pool, as('cat', space), space.id, { name: 'r' }),
    ).rejects.toMatchObject({ code: 'insufficient_role' });
  });

  test('a one-to-one conversation takes a single call', async () => {
    const room = await createChild(pool, as('ben', space), space.id, {
      name: 'dm',
      isPrivate: true,
      members: [
        { userId: 'cat', role: 'member' },
        { userId: 'ben', role: 'viewer' },
      ],
    });
    expect(room.role).toBe('admin');
    expect((await getRoom(pool, as('cat', space), room.id)).role).toBe('member');
    await expect(getRoom(pool, as('ada', space), room.id)).rejects.toMatchObject({
      code: 'room_not_found',
    });
  });

  test('a failed member rolls the room back', async () => {
    const attempt = createChild(pool, as('ben', space), space.id, {
      name: 'rolled-back',
      members: [{ userId: 'ghost', role: 'member' }],
    });
    await expect(attempt).rejects.toMatchObject({ code: 'user_not_in_space' });
    expect(names(await listChildren(pool, server, space.id))).not.toContain('rolled-back');
  });

  test('only the server sets external IDs, and metadata is limited', async () => {
    await expect(
      createChild(pool, as('ada', space), space.id, { name: 'r', externalId: 'x' }),
    ).rejects.toMatchObject({ code: 'external_id_not_allowed' });
    await expect(
      createChild(pool, server, space.id, { name: 'r', metadata: { x: 'y'.repeat(16_384) } }),
    ).rejects.toMatchObject({ code: 'metadata_too_large' });
  });
});
```

Create `packages/core/test/members.test.ts`:

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { listMembers, putMember, removeMember } from '../src/members.js';
import { createChild, getRoom, type Room } from '../src/rooms.js';
import { putUser } from '../src/users.js';
import { as, migratedPool, seed, server } from './helpers.js';

let pool: Pool;
let space: Room;
beforeAll(async () => {
  pool = await migratedPool();
  space = await seed(pool, ['ada', 'ben', 'stranger']);
  await putUser(pool, 'ben', { name: 'Ben', email: 'ben@example.com' });
  await putMember(pool, server, space.id, 'ada', 'admin');
  await putMember(pool, server, space.id, 'ben', 'viewer');
});
afterAll(() => pool.end());

test('lists direct and inherited roles, with email only for the server', async () => {
  const room = await createChild(pool, server, space.id, { name: 'r' });
  await putMember(pool, server, room.id, 'ben', 'member');
  const { items } = await listMembers(pool, as('ben', space), room.id);
  expect(items).toEqual([
    { userId: 'ada', name: 'ada', avatarUrl: null, role: 'admin', directRole: null },
    { userId: 'ben', name: 'Ben', avatarUrl: null, role: 'member', directRole: 'member' },
  ]);
  const page = await listMembers(pool, server, room.id, { limit: 1, cursor: 'ada' });
  expect(page.items[0]?.email).toBe('ben@example.com');
});

test('unknown people and people outside the space look the same to an admin', async () => {
  for (const id of ['stranger', 'ghost']) {
    await expect(putMember(pool, as('ada', space), space.id, id, 'member')).rejects.toMatchObject({
      code: 'user_not_in_space',
    });
  }
  await expect(putMember(pool, server, space.id, 'ghost', 'member')).rejects.toMatchObject({
    code: 'user_not_found',
  });
});

test('only admins manage members', async () => {
  await expect(putMember(pool, as('ben', space), space.id, 'ben', 'admin')).rejects.toMatchObject({
    code: 'insufficient_role',
  });
  await expect(removeMember(pool, as('ben', space), space.id, 'ada')).rejects.toMatchObject({
    code: 'insufficient_role',
  });
});

test('removal takes effect at once and does not touch inherited access', async () => {
  const room = await createChild(pool, server, space.id, { name: 'r', isPrivate: true });
  await putMember(pool, server, room.id, 'ben', 'member');
  await removeMember(pool, server, room.id, 'ben');
  await expect(getRoom(pool, as('ben', space), room.id)).rejects.toMatchObject({
    code: 'room_not_found',
  });
  const open = await createChild(pool, server, space.id, { name: 'open' });
  await expect(removeMember(pool, server, open.id, 'ben')).rejects.toMatchObject({
    code: 'membership_not_found',
  });
});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `pnpm --filter @roomtree/core exec vitest run test/rooms.test.ts test/members.test.ts`
Expected: FAIL, because `../src/rooms.js` and `../src/members.js` do not exist.

- [ ] **Step 3: Implement**

Create `packages/core/src/access.ts`:

```ts
import { validate as isUuid } from 'uuid';
import type { Db } from './db.js';
import { CoreError } from './errors.js';

export type Role = 'viewer' | 'member' | 'admin';

/** Who performs an operation. A user is always limited to the space of their token. */
export type Actor = { kind: 'server' } | { kind: 'user'; userId: string; spaceId: string };

const RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3 };

export interface RoomAccess {
  id: string;
  parentId: string | null;
  spaceId: string;
  accessRootId: string;
  path: string[];
  type: 'space' | 'room' | 'thread';
  isPrivate: boolean;
  /** Null only for the server, which needs no role. */
  role: Role | null;
}

/**
 * Loads a room and checks the actor's role in it. A room that is missing, in another
 * space or not accessible always gives `room_not_found`, so its existence never leaks.
 */
export async function authorize(
  db: Db,
  actor: Actor,
  roomId: string,
  minimum: Role,
): Promise<RoomAccess> {
  if (!isUuid(roomId)) throw new CoreError('room_not_found');
  const userId = actor.kind === 'user' ? actor.userId : null;
  const { rows } = await db.query<RoomAccess>(
    `select id, parent_id as "parentId", space_id as "spaceId",
       access_root_id as "accessRootId", path, type, is_private as "isPrivate",
       effective_role($2, path, access_root_id) as role
     from rooms where id = $1`,
    [roomId, userId],
  );
  const room = rows[0];
  if (!room) throw new CoreError('room_not_found');
  if (actor.kind === 'server') return room;
  if (room.spaceId !== actor.spaceId || !room.role) throw new CoreError('room_not_found');
  if (RANK[room.role] < RANK[minimum]) throw new CoreError('insufficient_role');
  return room;
}

/**
 * Structural changes lock the space row. Creating a room takes a shared lock; updating
 * and deleting take an exclusive one, so a branch cannot grow while it changes.
 */
export async function lockSpaceOf(tx: Db, roomId: string, mode: 'share' | 'update'): Promise<void> {
  if (!isUuid(roomId)) throw new CoreError('room_not_found');
  const { rowCount } = await tx.query(
    `select id from rooms where id = (select space_id from rooms where id = $1) for ${mode}`,
    [roomId],
  );
  if (!rowCount) throw new CoreError('room_not_found');
}
```

Create `packages/core/src/members.ts`:

```ts
import { type Actor, authorize, type Role } from './access.js';
import {
  type Db,
  type Page,
  type PageRequest,
  type Pool,
  pageLimit,
  toPage,
  withTransaction,
} from './db.js';
import { CoreError, FOREIGN_KEY_VIOLATION, hasPgCode } from './errors.js';

export interface Member {
  userId: string;
  name: string;
  avatarUrl: string | null;
  /** Present only for the server. */
  email?: string | null;
  /** Effective role, including inherited ones. */
  role: Role;
  /** Role set in this very room, or null when access is only inherited. */
  directRole: Role | null;
}

export async function listMembers(
  db: Db,
  actor: Actor,
  roomId: string,
  page: PageRequest = {},
): Promise<Page<Member>> {
  const room = await authorize(db, actor, roomId, 'viewer');
  const limit = pageLimit(page);
  const inherited = room.path.slice(room.path.indexOf(room.accessRootId));
  const { rows } = await db.query<Member>(
    `select u.id as "userId", u.name, u.avatar_url as "avatarUrl",
       ${actor.kind === 'server' ? 'u.email,' : ''}
       max(m.role) as role,
       max(m.role) filter (where m.room_id = $1) as "directRole"
     from memberships m join users u on u.id = m.user_id
     where m.room_id = any ($2::uuid[]) and m.role is not null
       and ($3::text is null or u.id > $3)
     group by u.id
     order by u.id
     limit $4`,
    [room.id, inherited, page.cursor ?? null, limit + 1],
  );
  return toPage(rows, limit, (member) => member.userId);
}

/** Writes a direct membership without checking the actor. */
export async function writeMembership(
  tx: Db,
  roomId: string,
  userId: string,
  role: Role,
): Promise<void> {
  await tx.query(
    `insert into memberships (room_id, user_id, role, updated_at)
     values ($1, $2, $3, clock_timestamp())
     on conflict (room_id, user_id) do update
       set role = excluded.role, updated_at = excluded.updated_at`,
    [roomId, userId, role],
  );
}

/** Checks that `actor` may add this person, and keeps them from being deleted meanwhile. */
export async function assertCanAdd(tx: Db, actor: Actor, userId: string): Promise<void> {
  const user = await tx.query(
    'select id from users where id = $1 and deleted_at is null for share',
    [userId],
  );
  if (actor.kind === 'server') {
    if (!user.rowCount) throw new CoreError('user_not_found');
    return;
  }
  const inSpace = await tx.query(
    `select 1 from memberships m join rooms r on r.id = m.room_id
     where m.user_id = $1 and m.role is not null and r.space_id = $2 limit 1`,
    [userId, actor.spaceId],
  );
  // One code for both cases: it must not reveal whether the person exists.
  if (!user.rowCount || !inSpace.rowCount) throw new CoreError('user_not_in_space');
}

export async function putMember(
  pool: Pool,
  actor: Actor,
  roomId: string,
  userId: string,
  role: Role,
): Promise<void> {
  try {
    await withTransaction(pool, async (tx) => {
      const room = await authorize(tx, actor, roomId, 'admin');
      await assertCanAdd(tx, actor, userId);
      await writeMembership(tx, room.id, userId, role);
    });
  } catch (error) {
    // The room was deleted between the check and the write.
    if (hasPgCode(error, FOREIGN_KEY_VIOLATION)) throw new CoreError('room_not_found');
    throw error;
  }
}

export async function removeMember(
  db: Db,
  actor: Actor,
  roomId: string,
  userId: string,
): Promise<void> {
  const room = await authorize(db, actor, roomId, 'admin');
  const { rowCount } = await db.query(
    `update memberships set role = null, updated_at = clock_timestamp()
     where room_id = $1 and user_id = $2 and role is not null`,
    [room.id, userId],
  );
  if (!rowCount) throw new CoreError('membership_not_found');
}
```

Create `packages/core/src/rooms.ts`:

```ts
import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import { type Actor, authorize, lockSpaceOf, type Role } from './access.js';
import {
  type Db,
  type Page,
  type PageRequest,
  type Pool,
  pageLimit,
  toPage,
  withTransaction,
} from './db.js';
import { CoreError, hasPgCode, UNIQUE_VIOLATION } from './errors.js';
import { assertCanAdd, writeMembership } from './members.js';

export type Metadata = Record<string, unknown>;

export interface Room {
  id: string;
  /** Null for a space, and also when the parent is not accessible to the actor. */
  parentId: string | null;
  spaceId: string;
  type: 'space' | 'room' | 'thread';
  name: string;
  isPrivate: boolean;
  externalId: string | null;
  metadata: Metadata;
  createdAt: Date;
  updatedAt: Date;
  /** The actor's role, or null for the server. */
  role: Role | null;
}

export interface SpaceInput {
  name: string;
  externalId?: string | undefined;
  metadata?: Metadata | undefined;
}

export interface ChildInput {
  name: string;
  type?: 'room' | 'thread' | undefined;
  isPrivate?: boolean | undefined;
  metadata?: Metadata | undefined;
  externalId?: string | undefined;
  members?: { userId: string; role: Role }[] | undefined;
}

export const MAX_METADATA_BYTES = 16 * 1024;

// $1 is always the user ID, or null for the server.
const SELECT_ROOM = `
  select r.id, r.space_id as "spaceId", r.type, r.name, r.is_private as "isPrivate",
    r.external_id as "externalId", r.metadata,
    r.created_at as "createdAt", r.updated_at as "updatedAt",
    effective_role($1, r.path, r.access_root_id) as role,
    case when $1::text is null
        or effective_role($1, parent.path, parent.access_root_id) is not null
      then r.parent_id end as "parentId"
  from rooms r left join rooms parent on parent.id = r.parent_id`;

function userIdOf(actor: Actor): string | null {
  return actor.kind === 'user' ? actor.userId : null;
}

function roomCursor(page: PageRequest): string | null {
  // A malformed cursor starts from the beginning instead of failing inside PostgreSQL.
  return page.cursor && isUuid(page.cursor) ? page.cursor : null;
}

function serializeMetadata(metadata: Metadata): string {
  const json = JSON.stringify(metadata);
  if (Buffer.byteLength(json) > MAX_METADATA_BYTES) throw new CoreError('metadata_too_large');
  return json;
}

async function readRoom(db: Db, actor: Actor, id: string): Promise<Room> {
  const { rows } = await db.query<Room>(`${SELECT_ROOM} where r.id = $2`, [userIdOf(actor), id]);
  if (!rows[0]) throw new CoreError('room_not_found');
  return rows[0];
}

/** Inserts a space. Returns null when `externalId` is already taken. */
export async function insertSpace(db: Db, input: SpaceInput): Promise<string | null> {
  const id = uuidv7();
  const { rowCount } = await db.query(
    `insert into rooms (id, space_id, access_root_id, path, type, name, external_id, metadata)
     values ($1, $1, $1, array[$1::uuid], 'space', $2, $3, $4)
     on conflict (external_id) do nothing`,
    [id, input.name, input.externalId ?? null, serializeMetadata(input.metadata ?? {})],
  );
  return rowCount ? id : null;
}

/** Server only: the caller must have verified the server key. */
export async function createSpace(db: Db, input: SpaceInput): Promise<Room> {
  const id = await insertSpace(db, input);
  if (!id) throw new CoreError('external_id_conflict');
  return readRoom(db, { kind: 'server' }, id);
}

/** Server only: the caller must have verified the server key. */
export async function listSpaces(
  db: Db,
  page: PageRequest & { externalId?: string | undefined } = {},
): Promise<Page<Room>> {
  const limit = pageLimit(page);
  const { rows } = await db.query<Room>(
    `${SELECT_ROOM}
     where r.type = 'space'
       and ($2::text is null or r.external_id = $2)
       and ($3::uuid is null or r.id > $3)
     order by r.id limit $4`,
    [null, page.externalId ?? null, roomCursor(page), limit + 1],
  );
  return toPage(rows, limit, (room) => room.id);
}

export async function getRoom(db: Db, actor: Actor, id: string): Promise<Room> {
  await authorize(db, actor, id, 'viewer');
  return readRoom(db, actor, id);
}

export async function listChildren(
  db: Db,
  actor: Actor,
  id: string,
  page: PageRequest = {},
): Promise<Page<Room>> {
  await authorize(db, actor, id, 'viewer');
  const limit = pageLimit(page);
  const { rows } = await db.query<Room>(
    `${SELECT_ROOM}
     where r.parent_id = $2
       and ($1::text is null or effective_role($1, r.path, r.access_root_id) is not null)
       and ($3::uuid is null or r.id > $3)
     order by r.id limit $4`,
    [userIdOf(actor), id, roomCursor(page), limit + 1],
  );
  return toPage(rows, limit, (room) => room.id);
}

/**
 * Topmost rooms a user can reach: accessible rooms without an accessible parent.
 * Such a room always has a direct membership, because inheriting access would
 * make its parent accessible too.
 */
export async function listEntryRooms(
  db: Db,
  actor: Extract<Actor, { kind: 'user' }>,
  page: PageRequest = {},
): Promise<Page<Room>> {
  const limit = pageLimit(page);
  const { rows } = await db.query<Room>(
    `${SELECT_ROOM}
     join memberships direct on direct.room_id = r.id
       and direct.user_id = $1 and direct.role is not null
     where r.space_id = $2
       and (r.parent_id is null
         or effective_role($1, parent.path, parent.access_root_id) is null)
       and ($3::uuid is null or r.id > $3)
     order by r.id limit $4`,
    [actor.userId, actor.spaceId, roomCursor(page), limit + 1],
  );
  return toPage(rows, limit, (room) => room.id);
}

export async function createChild(
  pool: Pool,
  actor: Actor,
  parentId: string,
  input: ChildInput,
): Promise<Room> {
  if (actor.kind === 'user' && input.externalId !== undefined) {
    throw new CoreError('external_id_not_allowed');
  }
  const metadata = serializeMetadata(input.metadata ?? {});
  try {
    return await withTransaction(pool, async (tx) => {
      await lockSpaceOf(tx, parentId, 'share');
      const parent = await authorize(tx, actor, parentId, 'member');
      const id = uuidv7();
      const isPrivate = input.isPrivate ?? false;
      await tx.query(
        `insert into rooms (id, parent_id, space_id, path, access_root_id, type, name,
           is_private, external_id, metadata, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          id,
          parent.id,
          parent.spaceId,
          [...parent.path, id],
          isPrivate ? id : parent.accessRootId,
          input.type ?? 'room',
          input.name,
          isPrivate,
          input.externalId ?? null,
          metadata,
          userIdOf(actor),
        ],
      );
      for (const member of input.members ?? []) {
        await assertCanAdd(tx, actor, member.userId);
        await writeMembership(tx, id, member.userId, member.role);
      }
      // Written last, so listing the creator among the members cannot lower their role.
      if (actor.kind === 'user') await writeMembership(tx, id, actor.userId, 'admin');
      return readRoom(tx, actor, id);
    });
  } catch (error) {
    if (hasPgCode(error, UNIQUE_VIOLATION)) throw new CoreError('external_id_conflict');
    throw error;
  }
}
```

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @roomtree/core exec vitest run test/rooms.test.ts test/members.test.ts`
Expected: 12 tests pass.

- [ ] **Step 5: Check everything and commit**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: no lint or type errors, and all tests pass. If only formatting fails, run `pnpm fix`.

```bash
git add packages/core
git commit -m "feat(core): add room tree and memberships

Refs #$ISSUE

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

### Task 4: Changing and deleting rooms

**Goal:** Change privacy and delete branches without breaking inheritance, and prove the permission rules against an independent model.

**Files:**
- Modify: `packages/core/src/rooms.ts`, `packages/core/test/rooms.test.ts`
- Test: `packages/core/test/permissions.property.test.ts`

**Interfaces:**
- Consumes: `lockSpaceOf`, `authorize`, `writeMembership`, `readRoom` and the rest of `rooms.ts` from Task 3; `lockEvents` from Task 2.
- Produces: `updateRoom(pool, actor, id, patch): Promise<Room>`, `deleteRoom(pool, actor, id): Promise<void>`, type `RoomPatch`.

- [ ] **Step 1: Write the failing tests**

In `packages/core/test/rooms.test.ts`, replace:

```ts
import {
  createChild,
  createSpace,
  getRoom,
  listChildren,
  listEntryRooms,
  listSpaces,
  type Room,
} from '../src/rooms.js';
```

with:

```ts
import {
  createChild,
  createSpace,
  deleteRoom,
  getRoom,
  listChildren,
  listEntryRooms,
  listSpaces,
  type Room,
  updateRoom,
} from '../src/rooms.js';
```

Append to `packages/core/test/rooms.test.ts`:

```ts
describe('updating', () => {
  test('closing a room keeps its editor in and shuts others out, reopening restores them', async () => {
    const room = await createChild(pool, server, space.id, { name: 'r' });
    const child = await createChild(pool, server, room.id, { name: 'child' });
    const closed = await updateRoom(pool, as('ada', space), room.id, { isPrivate: true });
    expect(closed).toMatchObject({ isPrivate: true, role: 'admin' });
    expect((await getRoom(pool, as('ada', space), child.id)).role).toBe('admin');
    await expect(getRoom(pool, as('ben', space), child.id)).rejects.toMatchObject({
      code: 'room_not_found',
    });
    await updateRoom(pool, as('ada', space), room.id, { isPrivate: false });
    expect((await getRoom(pool, as('ben', space), child.id)).role).toBe('member');
  });

  test('a space cannot be private', async () => {
    await expect(updateRoom(pool, server, space.id, { isPrivate: true })).rejects.toMatchObject({
      code: 'space_cannot_be_private',
    });
  });

  test('omitted fields stay unchanged', async () => {
    const room = await createChild(pool, server, space.id, { name: 'r', metadata: { a: 1 } });
    const updated = await updateRoom(pool, server, room.id, { name: 'renamed' });
    expect(updated).toMatchObject({ name: 'renamed', metadata: { a: 1 } });
  });

  test('concurrent renames of a space do not deadlock', async () => {
    const target = await createSpace(pool, { name: 'busy' });
    for (let round = 0; round < 10; round++) {
      await Promise.all(
        Array.from({ length: 8 }, (_, i) => updateRoom(pool, server, target.id, { name: `n${i}` })),
      );
    }
  });
});

describe('deleting', () => {
  test('removes the branch and records one event per room', async () => {
    const room = await createChild(pool, server, space.id, { name: 'r' });
    const child = await createChild(pool, server, room.id, { name: 'child' });
    await deleteRoom(pool, as('ada', space), room.id);
    await expect(getRoom(pool, server, child.id)).rejects.toMatchObject({ code: 'room_not_found' });
    const { rows } = await pool.query(
      "select payload->>'roomId' as id from events where payload->>'roomId' = any ($1)",
      [[room.id, child.id]],
    );
    expect(rows.map((row) => row.id).toSorted()).toEqual([room.id, child.id].toSorted());
  });

  test('a user cannot delete hidden rooms or a space, the server can', async () => {
    const room = await createChild(pool, server, space.id, { name: 'r' });
    await createChild(pool, server, room.id, { name: 'hidden', isPrivate: true });
    const ada = as('ada', space);
    await expect(deleteRoom(pool, ada, room.id)).rejects.toMatchObject({
      code: 'contains_private_rooms',
    });
    await expect(deleteRoom(pool, ada, space.id)).rejects.toMatchObject({
      code: 'insufficient_role',
    });
    await deleteRoom(pool, server, room.id);
  });

  test('concurrent creation, privacy changes and deletion keep the tree consistent', async () => {
    for (let round = 0; round < 10; round++) {
      const room = await createChild(pool, server, space.id, { name: 'r' });
      await Promise.allSettled([
        ...Array.from({ length: 5 }, () => createChild(pool, server, room.id, { name: 'c' })),
        updateRoom(pool, server, room.id, { isPrivate: true }),
        ...Array.from({ length: 5 }, () => createChild(pool, server, room.id, { name: 'c' })),
        ...(round % 2 ? [deleteRoom(pool, server, room.id)] : []),
      ]);
      const { rows } = await pool.query(
        'select access_root_id from rooms where path @> array[$1::uuid]',
        [room.id],
      );
      if (round % 2) expect(rows).toEqual([]);
      else expect(new Set(rows.map((row) => row.access_root_id))).toEqual(new Set([room.id]));
    }
  });
});
```

Create `packages/core/test/permissions.property.test.ts`:

```ts
import * as fc from 'fast-check';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Role } from '../src/access.js';
import type { Pool } from '../src/db.js';
import { putMember, removeMember } from '../src/members.js';
import {
  createChild,
  createSpace,
  deleteRoom,
  getRoom,
  listChildren,
  listEntryRooms,
  updateRoom,
} from '../src/rooms.js';
import { putUser } from '../src/users.js';
import { migratedPool, server } from './helpers.js';

const USERS = ['u0', 'u1', 'u2'];
const ORDER: Role[] = ['viewer', 'member', 'admin'];

/** Deliberately naive model: walks up parent links and shares no code with `core`. */
interface ModelRoom {
  id: string;
  parent: ModelRoom | null;
  isPrivate: boolean;
  roles: Map<string, Role>;
}

function modelRole(room: ModelRoom, user: string): Role | null {
  let best = -1;
  for (let at: ModelRoom | null = room; at; at = at.isPrivate ? null : at.parent) {
    const role = at.roles.get(user);
    if (role) best = Math.max(best, ORDER.indexOf(role));
  }
  return ORDER[best] ?? null;
}

function isInside(room: ModelRoom, branch: ModelRoom): boolean {
  for (let at: ModelRoom | null = room; at; at = at.parent) if (at === branch) return true;
  return false;
}

const target = fc.nat({ max: 1000 });
const user = fc.constantFrom(...USERS);
const operation = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ op: fc.constant('create' as const), target, isPrivate: fc.boolean() }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('put' as const),
      target,
      user,
      role: fc.constantFrom(...ORDER),
    }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('remove' as const), target, user }) },
  {
    weight: 3,
    arbitrary: fc.record({ op: fc.constant('privacy' as const), target, isPrivate: fc.boolean() }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('delete' as const), target }) },
);

let pool: Pool;
beforeAll(async () => {
  pool = await migratedPool();
  for (const id of USERS) await putUser(pool, id, { name: id });
});
afterAll(() => pool.end());

test('permissions match the reference model', { timeout: 180_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(operation, { minLength: 5, maxLength: 30 }), async (operations) => {
      const space = await createSpace(pool, { name: 'space' });
      const root: ModelRoom = { id: space.id, parent: null, isPrivate: false, roles: new Map() };
      let rooms = [root];

      for (const step of operations) {
        const room = rooms[step.target % rooms.length] as ModelRoom;
        if (step.op === 'create') {
          const { isPrivate } = step;
          const { id } = await createChild(pool, server, room.id, { name: 'r', isPrivate });
          rooms.push({ id, parent: room, isPrivate, roles: new Map() });
        } else if (step.op === 'put') {
          await putMember(pool, server, room.id, step.user, step.role);
          room.roles.set(step.user, step.role);
        } else if (step.op === 'remove') {
          if (!room.roles.delete(step.user)) continue;
          await removeMember(pool, server, room.id, step.user);
        } else if (room === root) {
          // A space can be neither private nor deleted here.
        } else if (step.op === 'privacy') {
          await updateRoom(pool, server, room.id, { isPrivate: step.isPrivate });
          room.isPrivate = step.isPrivate;
        } else {
          await deleteRoom(pool, server, room.id);
          rooms = rooms.filter((other) => !isInside(other, room));
        }
      }

      for (const userId of USERS) {
        const actor = { kind: 'user' as const, userId, spaceId: space.id };
        const visible = (room: ModelRoom | null) =>
          room !== null && modelRole(room, userId) !== null;
        for (const room of rooms) {
          const role = modelRole(room, userId);
          if (!role) {
            await expect(getRoom(pool, actor, room.id)).rejects.toMatchObject({
              code: 'room_not_found',
            });
            continue;
          }
          expect(await getRoom(pool, actor, room.id)).toMatchObject({
            role,
            parentId: visible(room.parent) ? room.parent?.id : null,
          });
          const children = await listChildren(pool, actor, room.id);
          expect(children.items.map((child) => child.id).toSorted()).toEqual(
            rooms
              .filter((r) => r.parent === room && visible(r))
              .map((r) => r.id)
              .toSorted(),
          );
        }
        const entries = await listEntryRooms(pool, actor);
        expect(entries.items.map((entry) => entry.id).toSorted()).toEqual(
          rooms
            .filter((r) => visible(r) && !visible(r.parent))
            .map((r) => r.id)
            .toSorted(),
        );
      }
    }),
    { numRuns: 40 },
  );
});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `pnpm --filter @roomtree/core exec vitest run test/rooms.test.ts test/permissions.property.test.ts`
Expected: FAIL, because `updateRoom` and `deleteRoom` are not functions.

- [ ] **Step 3: Implement**

In `packages/core/src/rooms.ts`, replace:

```ts
import { CoreError, hasPgCode, UNIQUE_VIOLATION } from './errors.js';
```

with:

```ts
import { CoreError, hasPgCode, UNIQUE_VIOLATION } from './errors.js';
import { lockEvents } from './events.js';
```

In `packages/core/src/rooms.ts`, replace:

```ts
export const MAX_METADATA_BYTES = 16 * 1024;
```

with:

```ts
export interface RoomPatch {
  name?: string | undefined;
  isPrivate?: boolean | undefined;
  metadata?: Metadata | undefined;
}

export const MAX_METADATA_BYTES = 16 * 1024;
```

Append to `packages/core/src/rooms.ts`:

```ts
export async function updateRoom(
  pool: Pool,
  actor: Actor,
  id: string,
  patch: RoomPatch,
): Promise<Room> {
  const metadata = patch.metadata === undefined ? null : serializeMetadata(patch.metadata);
  return withTransaction(pool, async (tx) => {
    // Exclusive even for a rename: the room may be the space row itself, and two shared
    // locks upgraded by the update below would deadlock.
    await lockSpaceOf(tx, id, 'update');
    const room = await authorize(tx, actor, id, 'admin');
    if (patch.isPrivate !== undefined && patch.isPrivate !== room.isPrivate) {
      await setPrivacy(tx, actor, room.id, patch.isPrivate);
    }
    await tx.query(
      `update rooms set name = coalesce($2, name), metadata = coalesce($3::jsonb, metadata),
         updated_at = clock_timestamp()
       where id = $1`,
      [room.id, patch.name ?? null, metadata],
    );
    return readRoom(tx, actor, room.id);
  });
}

async function setPrivacy(tx: Db, actor: Actor, id: string, isPrivate: boolean): Promise<void> {
  const { rows } = await tx.query<{ type: string; current: string; inherited: string | null }>(
    `select r.type, r.access_root_id as current, parent.access_root_id as inherited
     from rooms r left join rooms parent on parent.id = r.parent_id where r.id = $1`,
    [id],
  );
  const room = rows[0];
  if (!room?.inherited) throw new CoreError('space_cannot_be_private');
  await tx.query('update rooms set is_private = $2 where id = $1', [id, isPrivate]);
  // Rooms below another private room keep that room as their access root.
  await tx.query(
    `update rooms set access_root_id = $2
     where path @> array[$1::uuid] and access_root_id = $3`,
    [id, isPrivate ? id : room.inherited, room.current],
  );
  // Without a direct role, the person who closes the room would lock themselves out.
  if (isPrivate && actor.kind === 'user') await writeMembership(tx, id, actor.userId, 'admin');
}

/** Permanently deletes a room with everything below it. */
export async function deleteRoom(pool: Pool, actor: Actor, id: string): Promise<void> {
  await withTransaction(pool, async (tx) => {
    await lockSpaceOf(tx, id, 'update');
    const room = await authorize(tx, actor, id, 'admin');
    if (actor.kind === 'user') {
      if (room.type === 'space') throw new CoreError('insufficient_role');
      const hidden = await tx.query(
        `select 1 from rooms
         where path @> array[$1::uuid] and effective_role($2, path, access_root_id) is null
         limit 1`,
        [id, actor.userId],
      );
      if (hidden.rowCount) throw new CoreError('contains_private_rooms');
    }
    await tx.query(
      `insert into deleted_rooms (id, external_id, deleted_at)
       select id, external_id, clock_timestamp() from rooms where path @> array[$1::uuid]`,
      [id],
    );
    await lockEvents(tx);
    await tx.query(
      `insert into events (type, payload)
       select 'room.deleted', jsonb_build_object('roomId', id, 'spaceId', space_id)
       from rooms where path @> array[$1::uuid] order by id`,
      [id],
    );
    await tx.query('delete from rooms where path @> array[$1::uuid]', [id]);
  });
}
```

- [ ] **Step 4: Run the tests**

Run: `pnpm --filter @roomtree/core exec vitest run test/rooms.test.ts test/permissions.property.test.ts`
Expected: 16 tests pass.

- [ ] **Step 5: Check that the property test can fail**

In `setPrivacy`, temporarily replace `access_root_id = $3` with `$3::uuid is not null` and run the property test again.
Expected: FAIL with a counterexample. Restore the line and confirm that the test passes.

- [ ] **Step 6: Check everything and commit**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: no lint or type errors, and all tests pass. If only formatting fails, run `pnpm fix`.

```bash
git add packages/core
git commit -m "feat(core): change and delete rooms

Refs #$ISSUE

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

### Task 5: Identity from token claims

**Goal:** Turn the claims of a verified token into an actor, creating the user, space and membership when needed.

**Files:**
- Create: `packages/core/src/identity.ts`
- Test: `packages/core/test/identity.test.ts`

**Interfaces:**
- Consumes: `insertSpace`, `Actor`, `Role` from Task 3; `CoreError`, `withTransaction` from Task 1. The caller verifies the signature, issuer, audience and expiry.
- Produces: `resolveIdentity(pool, claims: TokenClaims): Promise<Identity>`, where `Identity` is `{ actor, roomId }`.

- [ ] **Step 1: Write the failing test**

Create `packages/core/test/identity.test.ts`:

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { resolveIdentity, type TokenClaims } from '../src/identity.js';
import { putMember, removeMember } from '../src/members.js';
import { createChild, createSpace, deleteRoom, getRoom } from '../src/rooms.js';
import { deleteUser, getUser, putUser } from '../src/users.js';
import { migratedPool, server } from './helpers.js';

let pool: Pool;
beforeAll(async () => {
  pool = await migratedPool();
});
afterAll(() => pool.end());

const now = Math.floor(Date.now() / 1000);
const PAST = now - 600;
const FUTURE = now + 600;

function claims(overrides: Partial<TokenClaims>): TokenClaims {
  return { sub: 'ada', name: 'Ada', roomId: 'acme', iat: PAST, ...overrides };
}

test('a token alone creates the user, the space and the membership', async () => {
  const token = claims({ roomId: 'solo', roomName: 'Solo Inc', role: 'member' });
  const { actor, roomId } = await resolveIdentity(pool, token);
  expect(await getRoom(pool, actor, roomId)).toMatchObject({
    name: 'Solo Inc',
    externalId: 'solo',
    type: 'space',
    role: 'member',
  });
  expect(await resolveIdentity(pool, token)).toEqual({ actor, roomId });
});

test('concurrent first requests create one space', async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      resolveIdentity(pool, claims({ sub: `p${i % 4}`, roomId: 'busy', role: 'member' })),
    ),
  );
  expect(new Set(results.map((result) => result.roomId)).size).toBe(1);
});

test('without a role, an unknown room is refused and a known one grants nothing', async () => {
  await expect(resolveIdentity(pool, claims({ roomId: 'typo' }))).rejects.toMatchObject({
    code: 'token_room_not_found',
  });
  const space = await createSpace(pool, { name: 'Known', externalId: 'known' });
  const { actor, roomId } = await resolveIdentity(pool, claims({ roomId: 'known' }));
  expect(roomId).toBe(space.id);
  await expect(getRoom(pool, actor, roomId)).rejects.toMatchObject({ code: 'room_not_found' });
});

test('a starting room below the space limits the token to that space', async () => {
  const space = await createSpace(pool, { name: 'S' });
  const room = await createChild(pool, server, space.id, { name: 'r' });
  const identity = await resolveIdentity(pool, claims({ roomId: room.id, role: 'viewer' }));
  expect(identity).toMatchObject({ roomId: room.id, actor: { spaceId: space.id } });
});

test('the latest role change wins', async () => {
  const old = claims({ sub: 'bob', roomId: 'roles', role: 'member' });
  const { actor, roomId } = await resolveIdentity(pool, old);
  const role = async () => (await getRoom(pool, actor, roomId)).role;

  await putMember(pool, server, roomId, 'bob', 'admin');
  await resolveIdentity(pool, old);
  expect(await role()).toBe('admin');

  await removeMember(pool, server, roomId, 'bob');
  await resolveIdentity(pool, old);
  await expect(role()).rejects.toMatchObject({ code: 'room_not_found' });

  await resolveIdentity(pool, { ...old, iat: FUTURE, role: 'viewer' });
  expect(await role()).toBe('viewer');
});

test('an old token does not recreate a deleted space, a newer one starts empty', async () => {
  const token = claims({ roomId: 'gone', role: 'admin' });
  const { roomId } = await resolveIdentity(pool, token);
  await deleteRoom(pool, server, roomId);
  await expect(resolveIdentity(pool, token)).rejects.toMatchObject({
    code: 'token_room_not_found',
  });
  const again = await resolveIdentity(pool, { ...token, iat: FUTURE });
  expect(again.roomId).not.toBe(roomId);
  await expect(resolveIdentity(pool, { ...token, roomId, iat: FUTURE })).rejects.toMatchObject({
    code: 'token_room_not_found',
  });
});

test('only a newer token updates the profile, and a missing claim clears nothing', async () => {
  const base = claims({ sub: 'eve', roomId: 'profiles', role: 'member' });
  await resolveIdentity(pool, { ...base, name: 'Eve', email: 'eve@example.com' });
  await resolveIdentity(pool, { ...base, name: 'Older', iat: PAST - 60 });
  expect((await getUser(pool, 'eve')).name).toBe('Eve');
  await resolveIdentity(pool, { ...base, name: 'Newer', iat: PAST + 60 });
  expect(await getUser(pool, 'eve')).toMatchObject({ name: 'Newer', email: 'eve@example.com' });
});

test('disabled and deleted users are refused until the server restores them', async () => {
  const token = claims({ sub: 'dan', roomId: 'blocked', role: 'member' });
  await resolveIdentity(pool, token);
  await putUser(pool, 'dan', { name: 'Dan', disabled: true });
  await expect(resolveIdentity(pool, token)).rejects.toMatchObject({ code: 'user_disabled' });
  await deleteUser(pool, 'dan');
  await expect(resolveIdentity(pool, { ...token, iat: FUTURE })).rejects.toMatchObject({
    code: 'user_deleted',
  });
  await putUser(pool, 'dan', { name: 'Dan' });
  const { actor, roomId } = await resolveIdentity(pool, token);
  await expect(getRoom(pool, actor, roomId)).rejects.toMatchObject({ code: 'room_not_found' });
});

test('a user deleted during the request gets no membership', async () => {
  const space = await createSpace(pool, { name: 'Race', externalId: 'race' });
  await resolveIdentity(pool, claims({ sub: 'fay', roomId: 'race' }));
  const tx = await pool.connect();
  await tx.query('begin');
  await tx.query("update users set deleted_at = clock_timestamp() where id = 'fay'");
  const request = resolveIdentity(pool, claims({ sub: 'fay', roomId: 'race', role: 'admin' }));
  const outcome = expect(request).rejects.toMatchObject({ code: 'user_deleted' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await tx.query('commit');
  tx.release();
  await outcome;
  const { rows } = await pool.query('select 1 from memberships where room_id = $1', [space.id]);
  expect(rows).toEqual([]);
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/core exec vitest run test/identity.test.ts`
Expected: FAIL, because `../src/identity.js` does not exist.

- [ ] **Step 3: Implement**

Create `packages/core/src/identity.ts`:

```ts
import type { PoolClient } from 'pg';
import { validate as isUuid } from 'uuid';
import type { Actor, Role } from './access.js';
import { type Db, type Pool, withTransaction } from './db.js';
import { CoreError, FOREIGN_KEY_VIOLATION, hasPgCode } from './errors.js';
import { insertSpace } from './rooms.js';

/** Claims of a token whose signature, issuer, audience and expiry are already verified. */
export interface TokenClaims {
  sub: string;
  roomId: string;
  name: string;
  /** Seconds since the Unix epoch. */
  iat: number;
  role?: Role | undefined;
  roomName?: string | undefined;
  email?: string | undefined;
  avatarUrl?: string | undefined;
}

export interface Identity {
  actor: Extract<Actor, { kind: 'user' }>;
  /** Roomtree ID of the starting room. It does not imply access to that room. */
  roomId: string;
}

/** Turns verified claims into an actor, creating the user, space and membership if needed. */
export async function resolveIdentity(pool: Pool, claims: TokenClaims): Promise<Identity> {
  try {
    return await withTransaction(pool, async (tx) => {
      await syncUser(tx, claims);
      const room = (await findRoom(tx, claims.roomId)) ?? (await createFromToken(tx, claims));
      if (claims.role) await applyRole(tx, room.id, claims, claims.role);
      return {
        actor: { kind: 'user', userId: claims.sub, spaceId: room.spaceId },
        roomId: room.id,
      };
    });
  } catch (error) {
    // The room was deleted while its membership was being written.
    if (hasPgCode(error, FOREIGN_KEY_VIOLATION)) throw new CoreError('token_room_not_found');
    throw error;
  }
}

async function syncUser(tx: PoolClient, claims: TokenClaims): Promise<void> {
  const read = () =>
    tx.query<{ disabled: boolean; deleted: boolean; stale: boolean }>(
      `select disabled_at is not null as disabled, deleted_at is not null as deleted,
         profile_updated_at < to_timestamp($2) as stale
       from users where id = $1`,
      [claims.sub, claims.iat],
    );
  const profile = [claims.sub, claims.name, claims.email ?? null, claims.avatarUrl ?? null];
  let user = (await read()).rows[0];
  if (!user) {
    await tx.query(
      `insert into users (id, name, email, avatar_url, profile_updated_at)
       values ($1, $2, $3, $4, to_timestamp($5)) on conflict (id) do nothing`,
      [...profile, claims.iat],
    );
    user = (await read()).rows[0];
  }
  if (!user || user.deleted) throw new CoreError('user_deleted');
  if (user.disabled) throw new CoreError('user_disabled');
  if (!user.stale) return;
  // The conditions are repeated because a concurrent request may have changed the row.
  await tx.query(
    `update users set name = $2, email = coalesce($3, email),
       avatar_url = coalesce($4, avatar_url), profile_updated_at = to_timestamp($5)
     where id = $1 and deleted_at is null and profile_updated_at < to_timestamp($5)`,
    [...profile, claims.iat],
  );
}

interface FoundRoom {
  id: string;
  spaceId: string;
}

async function findRoom(db: Db, roomId: string): Promise<FoundRoom | undefined> {
  const { rows } = await db.query<FoundRoom>(
    `select id, space_id as "spaceId" from rooms
     where external_id = $1 or id = $2
     order by (external_id = $1) desc nulls last limit 1`,
    [roomId, isUuid(roomId) ? roomId : null],
  );
  return rows[0];
}

async function createFromToken(tx: PoolClient, claims: TokenClaims): Promise<FoundRoom> {
  if (!claims.role) throw new CoreError('token_room_not_found');
  const deleted = await tx.query(
    `select 1 from deleted_rooms
     where id = $2 or (external_id = $1 and deleted_at >= to_timestamp($3)) limit 1`,
    [claims.roomId, isUuid(claims.roomId) ? claims.roomId : null, claims.iat],
  );
  if (deleted.rowCount) throw new CoreError('token_room_not_found');
  const id = await insertSpace(tx, {
    name: claims.roomName ?? claims.roomId,
    externalId: claims.roomId,
  });
  if (id) return { id, spaceId: id };
  // A concurrent request created the space first.
  const existing = await findRoom(tx, claims.roomId);
  if (!existing) throw new CoreError('token_room_not_found');
  return existing;
}

/** The latest change wins, so a token only applies when it is newer than the membership. */
async function applyRole(
  tx: PoolClient,
  roomId: string,
  claims: TokenClaims,
  role: Role,
): Promise<void> {
  const current = await tx.query(
    `select 1 from memberships
     where room_id = $1 and user_id = $2 and updated_at >= to_timestamp($3)`,
    [roomId, claims.sub, claims.iat],
  );
  if (current.rowCount) return;
  // Keeps the user from being deleted before the membership is written.
  const user = await tx.query(
    'select 1 from users where id = $1 and deleted_at is null for share',
    [claims.sub],
  );
  if (!user.rowCount) throw new CoreError('user_deleted');
  await tx.query(
    `insert into memberships (room_id, user_id, role, updated_at)
     values ($1, $2, $3, to_timestamp($4))
     on conflict (room_id, user_id) do update
       set role = excluded.role, updated_at = excluded.updated_at
       where memberships.updated_at < excluded.updated_at`,
    [roomId, claims.sub, role, claims.iat],
  );
}
```

- [ ] **Step 4: Run the test**

Run: `pnpm --filter @roomtree/core exec vitest run test/identity.test.ts`
Expected: 9 tests pass.

- [ ] **Step 5: Check everything and commit**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: no lint or type errors, and all tests pass. If only formatting fails, run `pnpm fix`.

```bash
git add packages/core
git commit -m "feat(core): resolve identity from token claims

Refs #$ISSUE

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

### Task 6: Service registry and public API

**Goal:** Store which services are running, and publish a documented entry point for the package.

**Files:**
- Create: `packages/core/src/{services,index}.ts`, `packages/core/README.md`
- Test: `packages/core/test/services.test.ts`

**Interfaces:**
- Consumes: all previous tasks.
- Produces: `heartbeat(db, service)`, `listServices(db): Promise<ServiceStatus[]>`, `removeService(db, name)`, `HEARTBEAT_INTERVAL_MS`; the `@roomtree/core` package that plan 1B imports.

- [ ] **Step 1: Write the failing test**

Create `packages/core/test/services.test.ts`:

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { heartbeat, listServices, removeService } from '../src/services.js';
import { migratedPool } from './helpers.js';

let pool: Pool;
beforeAll(async () => {
  pool = await migratedPool();
});
afterAll(() => pool.end());

test('a silent service becomes unavailable and can be removed', async () => {
  const chat = { name: 'chat', publicUrl: 'https://chat.example.com', version: '1.0.0' };
  await heartbeat(pool, { ...chat, version: '0.9.0' });
  await heartbeat(pool, chat);
  expect(await listServices(pool)).toEqual([{ ...chat, state: 'available' }]);
  await pool.query("update services set last_seen_at = now() - interval '61 seconds'");
  expect(await listServices(pool)).toEqual([{ ...chat, state: 'unavailable' }]);
  await removeService(pool, 'chat');
  await expect(removeService(pool, 'chat')).rejects.toMatchObject({ code: 'service_not_found' });
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/core exec vitest run test/services.test.ts`
Expected: FAIL, because `../src/services.js` does not exist.

- [ ] **Step 3: Implement**

Create `packages/core/src/services.ts`:

```ts
import type { Db } from './db.js';
import { CoreError } from './errors.js';

export const HEARTBEAT_INTERVAL_MS = 20_000;
export const UNAVAILABLE_AFTER_SECONDS = 60;

export interface ServiceRegistration {
  name: string;
  publicUrl: string;
  version: string;
}

export interface ServiceStatus extends ServiceRegistration {
  state: 'available' | 'unavailable';
}

export async function heartbeat(db: Db, service: ServiceRegistration): Promise<void> {
  await db.query(
    `insert into services (name, public_url, version, last_seen_at)
     values ($1, $2, $3, clock_timestamp())
     on conflict (name) do update set public_url = excluded.public_url,
       version = excluded.version, last_seen_at = excluded.last_seen_at`,
    [service.name, service.publicUrl, service.version],
  );
}

export async function listServices(db: Db): Promise<ServiceStatus[]> {
  const { rows } = await db.query<ServiceStatus>(
    `select name, public_url as "publicUrl", version,
       case when last_seen_at > clock_timestamp() - make_interval(secs => $1)
         then 'available' else 'unavailable' end as state
     from services order by name`,
    [UNAVAILABLE_AFTER_SECONDS],
  );
  return rows;
}

export async function removeService(db: Db, name: string): Promise<void> {
  const { rowCount } = await db.query('delete from services where name = $1', [name]);
  if (!rowCount) throw new CoreError('service_not_found');
}
```

Create `packages/core/src/index.ts`:

```ts
export { type Actor, authorize, type Role, type RoomAccess } from './access.js';
export {
  createPool,
  type Db,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  type Page,
  type PageRequest,
  type Pool,
} from './db.js';
export { CoreError, type CoreErrorCode } from './errors.js';
export { type CoreEvent, consumeEvents, registerConsumer } from './events.js';
export { type Identity, resolveIdentity, type TokenClaims } from './identity.js';
export { listMembers, type Member, putMember, removeMember } from './members.js';
export { type MigrationResult, migrate } from './migrate.js';
export {
  type ChildInput,
  createChild,
  createSpace,
  deleteRoom,
  getRoom,
  listChildren,
  listEntryRooms,
  listSpaces,
  MAX_METADATA_BYTES,
  type Metadata,
  type Room,
  type RoomPatch,
  type SpaceInput,
  updateRoom,
} from './rooms.js';
export {
  HEARTBEAT_INTERVAL_MS,
  heartbeat,
  listServices,
  removeService,
  type ServiceRegistration,
  type ServiceStatus,
} from './services.js';
export { deleteUser, getUser, putUser, type User, type UserInput } from './users.js';
```

Create `packages/core/README.md`:

````markdown
# @roomtree/core

Users, rooms, permissions and events shared by all Roomtree services. It talks to the
shared `core` PostgreSQL database (version 14 or later) and knows nothing about HTTP.

## Usage

```ts
import { createPool, getRoom, migrate, resolveIdentity } from '@roomtree/core';

const pool = createPool(process.env.CORE_DATABASE_URL);
await migrate(pool);

// `claims` must come from a token whose signature and expiry are already verified.
const { actor, roomId } = await resolveIdentity(pool, claims);
const room = await getRoom(pool, actor, roomId);
```

## Rules worth knowing

- Every operation takes an `Actor`: the server, or a user limited to one space.
- A missing room and an inaccessible room both raise `room_not_found`.
- Expected failures are `CoreError`s with a stable `code`.
- `createSpace`, `listSpaces`, `putUser`, `getUser`, `deleteUser` and `removeService`
  do not check permissions. Call them only for a verified server key.
- `consumeEvents` delivers at least once, so handlers must be idempotent.

## Tests

Tests start PostgreSQL in a container, so Docker must be running: `pnpm test`.
````

- [ ] **Step 4: Run the test and build**

Run: `pnpm --filter @roomtree/core exec vitest run test/services.test.ts`
Expected: 1 test passes.

Run: `pnpm build && cd packages/core && node -e "import('@roomtree/core').then((m) => console.log(typeof m.resolveIdentity))"`
Expected: `function`

- [ ] **Step 5: Check everything and commit**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: no lint or type errors, and all tests pass. If only formatting fails, run `pnpm fix`.

```bash
git add packages/core
git commit -m "feat(core): add service registry and public API

Refs #$ISSUE

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```
