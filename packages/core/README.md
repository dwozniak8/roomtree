# @roomtree/core

Users, rooms, permissions and events shared by all Roomtree services. It talks to the
shared `core` PostgreSQL database (version 14 or later) and knows nothing about HTTP.

## Usage

```ts
import { createDatabase, getRoom, getSchemaState, resolveIdentity } from '@roomtree/core';

const db = createDatabase(process.env.CORE_DATABASE_URL);
if ((await getSchemaState(db)) === 'outdated') throw new Error('Run roomtree-core-migrate first');

// `claims` must come from a token whose signature and expiry are already verified.
const { actor, roomId } = await resolveIdentity(db, claims);
const room = await getRoom(db, actor, roomId);
```

## Migrations

Run them once per deployment, before any service starts:

```sh
CORE_DATABASE_URL=postgres://... roomtree-core-migrate
```

Services must not migrate this database. They only check it with `getSchemaState`.

To change the schema, edit `src/schema.ts` and run `pnpm db:generate` in this package. Commit
the generated files. SQL functions need `pnpm db:generate --custom --name <name>`. Until the
first release, the initial migration may be regenerated instead and databases recreated.

## Rules worth knowing

- Every operation takes an `Actor`: the server, or a user limited to one space.
- A missing room and an inaccessible room both raise `room_not_found`.
- Expected failures are `CoreError`s with a stable `code`.
- `createSpace`, `listSpaces`, `putUser`, `getUser`, `deleteUser` and `removeService`
  do not check permissions. Call them only for a verified server key.
- `consumeEvents` delivers at least once, so handlers must be idempotent.

## Tests

Tests start PostgreSQL in a container, so Docker must be running: `pnpm test`.
