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
