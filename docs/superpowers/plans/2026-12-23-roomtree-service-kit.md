# Roomtree Service Kit and Dashboard Implementation Plan (1B)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@roomtree/service-kit`, the HTTP server every Roomtree service shares, and `dashboard`, the first container that uses it.

**Architecture:** `createApp` builds a Fastify server with authentication, the common routes, errors, logs and OpenAPI, and can be tested without a network. `startService` adds what a running container needs: configuration, the schema check, listening and the heartbeat. A service passes its own routes to it. `core` keeps every permission rule; the kit only decides who is calling.

**Tech Stack:** TypeScript, Node.js 24, Fastify 5, Zod 4, `jose`, `@fastify/swagger`, `@fastify/cors`, Vitest, Testcontainers, Docker.

**Spec:** [Foundation design](../specs/2026-12-23-roomtree-foundation-design.md), sections 4.1 (JWT verification), 4.2, 7, 8 (heartbeat loop), 10, 12 and 15.

## Where this fits

| Plan | Delivers | State |
|---|---|---|
| [1A](2026-12-23-roomtree-core.md) | `@roomtree/core` | done |
| **1B (this one)** | `@roomtree/service-kit` and the `dashboard` container | done |
| 1C | SDK, integration guide, Docker Compose, CI, open source files | not started |

Left to 1C on purpose: committing the generated OpenAPI file, `docs/` with a page per error code, publishing amd64 and arm64 images, and the end-to-end scenario on Docker Compose. `DATABASE_URL` comes with the first service that has its own database.

The delivered code differs from the code in this plan where reviews found defects; the commits explain why. The reviews also left this work for later:

- **1C:** tell adopters to set `kid` in their tokens and keys; remove the unused `*Input` schemas and `additionalProperties: false` on responses from the OpenAPI document before committing it; cache dependencies in the Dockerfile; make `roomtree-core-migrate` available in the image; document that a `DELETE` with a JSON content type needs a body.
- **First domain service:** export `pageQuery` and mention strict query schemas in the README; show which route or plugin failed at startup; limit the wait for an `onClose` hook that hangs after a failed startup; log a warning for PostgreSQL error `22P02`, which can also hide our own bad casts.
- **Before the first release:** a query timeout that destroys the connection, because every request hangs when the network drops packets without an error; move `@types/pg` to the dependencies of `core`; decide on peer dependencies for Fastify and Zod.
  - Decide whether `PUT /v1/users/{id}` without `disabled` should restore a blocked person, and record it in the spec.
  - Reserve the `@roomtree` scope on npm; ship `src` with the source maps and absolute README links in `core` and `service-kit`; decide how the SDK covers the document of a second service.
  - Protect `v*` tags, because the release workflow does not check that the commit is on `main` and passed CI.
  - Write down the release order: change the version, `pnpm generate`, changelog, merge, tag.
  - After the first image, make its GHCR package public.
  - `roomtree-core-migrate`: refuse a `CORE_DATABASE_URL` that does not start with `postgres://` or `postgresql://`, because the error for such a value is unclear and can contain part of the password; say so when the connection timed out.
  - Guides: say `up -d` instead of `restart` for Compose also in the `JWT_PUBLIC_KEY` steps and under `invalid_server_key`.
- **Drive (stage 3):** do not log an interrupted upload as `service_unavailable`.

## Global Constraints

- All repository content is in English.
- License: Apache 2.0. Dependencies must have licenses compatible with it; every new one here is MIT.
- Node.js 24 or later; pnpm 10.33.2; exact dependency versions, as written in each `package.json`.
- Tests use real PostgreSQL in a container, with no database mocks. Docker must be running.
- A missing room and an inaccessible room must be indistinguishable: both give `404 room_not_found`.
- A service never migrates the `core` database. It calls `getSchemaState` and refuses to start on `outdated`.
- Logs contain no tokens, keys or profile data. Configuration errors contain no values.
- Biome formats and lints; do not add ESLint or Prettier.
- Before writing functionality of your own, check whether a popular package already provides it, starting with the installed ones. Add a package only when it greatly simplifies the work, never just in case. If a task's code turns out to duplicate one, report it instead of adding a dependency on your own.
- No secrets in the repository, and no telemetry.
- Every commit references an issue on the [project board](https://github.com/users/dwozniak8/projects/9).

## Decisions made in this plan

- **Zod for every schema.** Configuration, token claims, routes and OpenAPI share one library, and one definition validates a request and documents it.
- **`jose` does the JWKS work:** fetching, caching, timeouts and the limit on refetching. `keys.ts` adds two things it lacks: a background refresh and a retry limit after a failure.
- **Keys are refreshed after 10 minutes.** A key the adopter removes stops working then, not after an hour, and an outage has to last at least 50 minutes before tokens are refused.
- **Access is declared per route.** A route without `config.access` stops the service from starting, so a forgotten check cannot expose anything.
- **Missing or wrong kind of credentials: `401 credentials_required`.** That includes a server key on a token-only route.
- **Unknown fields in a request body are refused.** Otherwise a misspelled `isPrivate` would silently create a public room.
- **Limits the spec leaves open:** IDs and names up to 255 characters, 100 members when creating a room, 1 MiB per request body.
- **Error `type` is `urn:roomtree:error:<code>`**, which stays valid wherever the documentation moves. Task 4 adds this and the missing statuses to the spec.
- **A private `@roomtree/testing` package** holds the test database and token issuer, which three packages now need.

## Before you start

Branch from `feat/core`: `git switch feat/core && git switch -c feat/service-kit`.

Before each task, create its issue with the task's title and goal, add it to the board, and keep the number for the commit:

```bash
URL=$(gh issue create -R dwozniak8/roomtree --title "<task title>" --body "<task goal>")
gh project item-add 9 --owner dwozniak8 --url "$URL"
ISSUE=${URL##*/}
```

If a matching issue already exists, use its number instead. Shell variables may not survive between commands, so set `ISSUE` again in the command that commits.

## File Structure

| File | Responsibility |
|---|---|
| `packages/testing/src/global-setup.ts`, `database.ts` | PostgreSQL container and empty databases for tests |
| `packages/testing/src/tokens.ts` | plays the adopter's backend: signs tokens and serves a JWKS |
| `packages/service-kit/src/config.ts` | environment variables to a typed `Config` |
| `packages/service-kit/src/errors.ts` | every error code with its status, and `application/problem+json` |
| `packages/service-kit/src/keys.ts` | finds token keys in the adopter's JWKS |
| `packages/service-kit/src/tokens.ts` | a token to verified claims |
| `packages/service-kit/src/schemas.ts` | request and response schemas shared by routes |
| `packages/service-kit/src/auth.ts` | who is calling: `request.actor` and `request.identity` |
| `packages/service-kit/src/logging.ts` | log serializers that drop sensitive data |
| `packages/service-kit/src/openapi.ts` | OpenAPI from the route schemas |
| `packages/service-kit/src/routes/*.ts` | common routes, one file per resource |
| `packages/service-kit/src/app.ts` | assembles the server, without starting it |
| `packages/service-kit/src/service.ts` | startup, heartbeat and shutdown |
| `apps/dashboard/src/routes.ts`, `main.ts` | the service directory and the program that runs it |
| `apps/dashboard/Dockerfile` | the image, which also carries the migration command |

---

### Task 1: Shared test package and database error helpers

**Goal:** Let other packages reuse the test database, and let services tell an unreachable database from a failed query.

**Files:**
- Create: `packages/testing/package.json`, `packages/testing/tsconfig.json`, `packages/testing/src/index.ts`, `packages/testing/src/database.ts`
- Move: `packages/core/test/global-setup.ts` to `packages/testing/src/global-setup.ts`
- Modify: `packages/core/package.json`, `packages/core/vitest.config.ts`, `packages/core/src/db.ts`, `packages/core/src/errors.ts`, `packages/core/src/index.ts`, `packages/core/test/helpers.ts`, `packages/core/test/migrate.test.ts`
- Test: `packages/core/test/errors.test.ts`

**Interfaces:**
- Consumes: `hasPgCode(error, code)` from `core`.
- Produces: `emptyDatabase(): Promise<string>` from `@roomtree/testing`; the Vitest global setup `@roomtree/testing/global-setup`; `isUnavailable(error: unknown): boolean` and `isUnstorableText(error: unknown): boolean` from `@roomtree/core`.

- [ ] **Step 1: Create the test package**

It is private and is used as TypeScript source, so it needs no build.

Create `packages/testing/package.json`:

```json
{
  "name": "@roomtree/testing",
  "version": "0.0.0",
  "private": true,
  "description": "Test database and tokens shared by the tests in this repository",
  "license": "Apache-2.0",
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./global-setup": "./src/global-setup.ts"
  },
  "scripts": {
    "typecheck": "tsc -p tsconfig.json"
  },
  "dependencies": {
    "@testcontainers/postgresql": "12.2.3",
    "pg": "8.23.1"
  },
  "devDependencies": {
    "@types/pg": "8.23.1"
  }
}
```

Create `packages/testing/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "noEmit": true },
  "include": ["src"]
}
```

Create `packages/testing/src/index.ts`:

```ts
export { emptyDatabase } from './database.js';
```

Create `packages/testing/src/database.ts`:

```ts
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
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
```

Create `packages/testing/src/global-setup.ts`:

```ts
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import type {} from './database.js';

export default async function setup(project: TestProject) {
  const container = await new PostgreSqlContainer('postgres:17-alpine').start();
  project.provide('postgresUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
```

- [ ] **Step 2: Use it in `core`**

```bash
git rm packages/core/test/global-setup.ts
```

Modify `packages/core/package.json`:

```diff
--- a/packages/core/package.json
+++ b/packages/core/package.json
@@ -26,7 +26,7 @@
     "uuid": "14.0.3"
   },
   "devDependencies": {
-    "@testcontainers/postgresql": "12.2.3",
+    "@roomtree/testing": "workspace:*",
     "@types/pg": "8.23.1",
     "drizzle-kit": "0.31.11",
     "fast-check": "5.0.1"
```

Modify `packages/core/vitest.config.ts`:

```diff
--- a/packages/core/vitest.config.ts
+++ b/packages/core/vitest.config.ts
@@ -2,7 +2,7 @@ import { defineConfig } from 'vitest/config';
 
 export default defineConfig({
   test: {
-    globalSetup: './test/global-setup.ts',
+    globalSetup: '@roomtree/testing/global-setup',
     testTimeout: 30_000,
     hookTimeout: 60_000,
   },
```

Modify `packages/core/test/helpers.ts`:

```diff
--- a/packages/core/test/helpers.ts
+++ b/packages/core/test/helpers.ts
@@ -1,6 +1,4 @@
-import { randomUUID } from 'node:crypto';
-import pg from 'pg';
-import { inject } from 'vitest';
+import { emptyDatabase } from '@roomtree/testing';
 import type { Actor } from '../src/access.js';
 import { createDatabase, type Database } from '../src/db.js';
 import { migrate } from '../src/migrate.js';
@@ -13,19 +11,6 @@ export function as(userId: string, space: Room): Actor {
   return { kind: 'user', userId, spaceId: space.id };
 }
 
-/** Creates an empty database on the shared test server and returns its URL. */
-export async function emptyDatabase(): Promise<string> {
-  const base = inject('postgresUrl');
-  const name = `t_${randomUUID().replaceAll('-', '')}`;
-  const admin = new pg.Client({ connectionString: base });
-  await admin.connect();
-  await admin.query(`create database ${name}`);
-  await admin.end();
-  const url = new URL(base);
-  url.pathname = `/${name}`;
-  return url.toString();
-}
-
 export async function migratedDatabase(): Promise<Database> {
   const db = createDatabase(await emptyDatabase());
   await migrate(db);
```

Modify `packages/core/test/migrate.test.ts`:

```diff
--- a/packages/core/test/migrate.test.ts
+++ b/packages/core/test/migrate.test.ts
@@ -1,10 +1,10 @@
 import { createRequire } from 'node:module';
+import { emptyDatabase } from '@roomtree/testing';
 import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
 import { afterEach, beforeEach, expect, test } from 'vitest';
 import { createDatabase, type Database } from '../src/db.js';
 import { getSchemaState, migrate } from '../src/migrate.js';
 import * as schema from '../src/schema.js';
-import { emptyDatabase } from './helpers.js';
 
 let db: Database;
 beforeEach(async () => {
```

- [ ] **Step 3: Check that nothing broke**

Run: `pnpm install && pnpm --filter @roomtree/core test`
Expected: PASS, 39 tests.

- [ ] **Step 4: Write the failing test**

Create `packages/core/test/errors.test.ts`:

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createDatabase, type Database } from '../src/db.js';
import { isUnavailable, isUnstorableText } from '../src/errors.js';
import { createSpace } from '../src/rooms.js';
import { migratedDatabase } from './helpers.js';

let db: Database;
beforeAll(async () => {
  db = await migratedDatabase();
});
afterAll(() => db.$client.end());

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.fail('expected a failure'),
    (error: unknown) => error,
  );

test('an unreachable database is told apart from a failed query', async () => {
  const down = createDatabase('postgres://nobody@127.0.0.1:1/none');
  expect(isUnavailable(await failure(down.execute('select 1')))).toBe(true);
  expect(isUnavailable(await failure(db.execute('select nonsense')))).toBe(false);
  const killed = db.execute('select pg_terminate_backend(pg_backend_pid())');
  expect(isUnavailable(await failure(killed))).toBe(true);
});

test('text that PostgreSQL cannot store is recognized', async () => {
  const name = await failure(createSpace(db, { name: 'a\0b' }));
  expect(isUnstorableText(name)).toBe(true);
  const metadata = await failure(createSpace(db, { name: 'a', metadata: { key: '\ud800' } }));
  expect(isUnstorableText(metadata)).toBe(true);
});
```

- [ ] **Step 5: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/core exec vitest run test/errors.test.ts`
Expected: FAIL, `isUnavailable is not a function`.

- [ ] **Step 6: Implement the helpers**

The connection timeout matters too: without it, a request to an unreachable host waits for minutes instead of getting a 503.

Modify `packages/core/src/errors.ts`:

```diff
--- a/packages/core/src/errors.ts
+++ b/packages/core/src/errors.ts
@@ -31,5 +31,22 @@ export function hasPgCode(error: unknown, code: string): boolean {
   return ('code' in error && error.code === code) || hasPgCode(error.cause, code);
 }
 
+const UNAVAILABLE =
+  /^(08...|53300|57P0[1-3]|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/;
+// `pg` gives these errors no code.
+const UNAVAILABLE_MESSAGE = /^(Connection terminated|timeout exceeded when trying to connect)/;
+
+/** True when the database cannot be reached, as opposed to a query that failed. */
+export function isUnavailable(error: unknown): boolean {
+  if (!(error instanceof Error)) return false;
+  if ('code' in error && UNAVAILABLE.test(String(error.code))) return true;
+  return UNAVAILABLE_MESSAGE.test(error.message) || isUnavailable(error.cause);
+}
+
+/** True for text PostgreSQL cannot store, such as a NUL character. */
+export function isUnstorableText(error: unknown): boolean {
+  return ['22021', '22P02', '22P05'].some((code) => hasPgCode(error, code));
+}
+
 export const UNIQUE_VIOLATION = '23505';
 export const FOREIGN_KEY_VIOLATION = '23503';
```

Modify `packages/core/src/index.ts`:

```diff
--- a/packages/core/src/index.ts
+++ b/packages/core/src/index.ts
@@ -8,7 +8,7 @@ export {
   type Page,
   type PageRequest,
 } from './db.js';
-export { CoreError, type CoreErrorCode } from './errors.js';
+export { CoreError, type CoreErrorCode, isUnavailable, isUnstorableText } from './errors.js';
 export { type CoreEvent, consumeEvents, registerConsumer } from './events.js';
 export { type Identity, resolveIdentity, type TokenClaims } from './identity.js';
 export { listMembers, type Member, putMember, removeMember } from './members.js';
```

Modify `packages/core/src/db.ts`:

```diff
--- a/packages/core/src/db.ts
+++ b/packages/core/src/db.ts
@@ -8,7 +8,7 @@ export type Database = NodePgDatabase & { $client: pg.Pool };
 export type Db = PgDatabase<NodePgQueryResultHKT>;
 
 export function createDatabase(connectionString: string): Database {
-  const pool = new pg.Pool({ connectionString });
+  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 });
   // Without a listener, an error on an idle connection would crash the process.
   pool.on('error', () => {});
   return drizzle({ client: pool });
```

- [ ] **Step 7: Run all tests**

Run: `pnpm --filter @roomtree/core test`
Expected: PASS, 41 tests.

- [ ] **Step 8: Commit**

```bash
pnpm fix && pnpm typecheck
git add packages pnpm-lock.yaml
git commit -m "test: share the test database and recognize database outages" -m "Refs #$ISSUE" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 2: Configuration

**Goal:** Read the configuration from environment variables and report every problem at once, without secret values.

**Files:**
- Create: `packages/service-kit/package.json`, `packages/service-kit/tsconfig.json`, `packages/service-kit/tsconfig.build.json`, `packages/service-kit/vitest.config.ts`, `packages/service-kit/src/config.ts`
- Modify: `package.json`
- Test: `packages/service-kit/test/config.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `loadConfig(env: NodeJS.ProcessEnv): Config`; `StartupError`, whose message is safe to print; `Config` with `coreDatabaseUrl`, `publicUrl`, `jwtIssuer`, `jwtKeys` (`{ url: URL }` or `{ publicKey: KeyObject; alg: string }`), `jwksMaxStaleSeconds`, `serverKeyHashes: Buffer[]`, `corsOrigins: string[]`, `port`, `logLevel`.

- [ ] **Step 1: Create the package**

Create `packages/service-kit/package.json`:

```json
{
  "name": "@roomtree/service-kit",
  "version": "0.0.0",
  "description": "HTTP server, authentication and common routes shared by all Roomtree services",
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
    "@fastify/cors": "11.4.3",
    "@fastify/swagger": "9.10.0",
    "@roomtree/core": "workspace:*",
    "fastify": "5.12.10",
    "fastify-type-provider-zod": "7.0.0",
    "jose": "6.3.1",
    "openapi-types": "12.1.3",
    "zod": "4.6.7"
  },
  "devDependencies": {
    "@roomtree/testing": "workspace:*"
  }
}
```

Create `packages/service-kit/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "noEmit": true },
  "include": ["src", "test", "vitest.config.ts"]
}
```

Create `packages/service-kit/tsconfig.build.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

Create `packages/service-kit/vitest.config.ts`:

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: '@roomtree/testing/global-setup',
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
```

Packages import each other's build output, so type checks and tests must build first.

Modify `package.json`:

```diff
--- a/package.json
+++ b/package.json
@@ -12,8 +12,8 @@
     "check": "biome check .",
     "fix": "biome check --write .",
     "prepare": "husky",
-    "test": "pnpm -r test",
-    "typecheck": "pnpm -r typecheck"
+    "test": "pnpm build && pnpm -r test",
+    "typecheck": "pnpm build && pnpm -r typecheck"
   },
   "devDependencies": {
     "@biomejs/biome": "2.6.12",
```

Run: `pnpm install`

pnpm warns that it cannot create the `roomtree-core-migrate` command until `core` is built. That is harmless.

- [ ] **Step 2: Write the failing test**

Create `packages/service-kit/test/config.test.ts`:

```ts
import { generateKeyPairSync } from 'node:crypto';
import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

const env = {
  CORE_DATABASE_URL: 'postgres://user:password@localhost/core',
  PUBLIC_URL: 'https://chat.example.com',
  JWT_ISSUER: 'https://adopter.example.com',
  JWT_JWKS_URL: 'https://adopter.example.com/jwks.json',
};

const pem = (key: ReturnType<typeof generateKeyPairSync>['publicKey']) =>
  key.export({ type: 'spki', format: 'pem' }).toString();

test('defaults apply, and an empty variable counts as unset', () => {
  expect(loadConfig({ ...env, PORT: '', JWT_PUBLIC_KEY: '', SERVER_KEY_HASHES: '' })).toEqual({
    coreDatabaseUrl: env.CORE_DATABASE_URL,
    publicUrl: env.PUBLIC_URL,
    jwtIssuer: env.JWT_ISSUER,
    jwtKeys: { url: new URL(env.JWT_JWKS_URL) },
    jwksMaxStaleSeconds: 3600,
    serverKeyHashes: [],
    corsOrigins: [],
    port: 3000,
    logLevel: 'info',
  });
});

test('lists are split on commas', () => {
  const hashes = ['a'.repeat(64), 'B'.repeat(64)];
  const config = loadConfig({
    ...env,
    SERVER_KEY_HASHES: hashes.join(', '),
    CORS_ORIGINS: 'https://a.example.com,http://localhost:5173',
  });
  expect(config.serverKeyHashes.map((hash) => hash.toString('hex'))).toEqual(
    hashes.map((hash) => hash.toLowerCase()),
  );
  expect(config.corsOrigins).toEqual(['https://a.example.com', 'http://localhost:5173']);
});

test('every problem is reported at once, without secret values', () => {
  const load = () =>
    loadConfig({
      CORE_DATABASE_URL: 'mysql://user:hunter2@localhost',
      JWT_ISSUER: 'x',
      SERVER_KEY_HASHES: 'plain-key',
      CORS_ORIGINS: 'https://a.example.com/path',
      PORT: 'abc',
    });
  expect(load).toThrow(/CORE_DATABASE_URL: must be a postgres/);
  expect(load).toThrow(/PUBLIC_URL: is required/);
  expect(load).toThrow(/SERVER_KEY_HASHES: must contain SHA-256/);
  expect(load).toThrow(/CORS_ORIGINS: must contain origins/);
  expect(load).toThrow(/PORT: must be a number/);
  expect(load).toThrow(/JWT_JWKS_URL, JWT_PUBLIC_KEY: set exactly one/);
  expect(load).not.toThrow(/hunter2|plain-key/);
});

test('both key sources at once are refused', () => {
  const key = pem(generateKeyPairSync('ed25519').publicKey);
  expect(() => loadConfig({ ...env, JWT_PUBLIC_KEY: key })).toThrow(/set exactly one/);
});

test('a public key determines the algorithm', () => {
  const load = (key: string) =>
    loadConfig({ ...env, JWT_JWKS_URL: undefined, JWT_PUBLIC_KEY: key }).jwtKeys;
  const ed25519 = generateKeyPairSync('ed25519');
  expect(load(pem(ed25519.publicKey))).toMatchObject({ alg: 'EdDSA' });
  expect(load(pem(ed25519.publicKey).replaceAll('\n', '\\n'))).toMatchObject({ alg: 'EdDSA' });
  const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  expect(load(pem(p256.publicKey))).toMatchObject({ alg: 'ES256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  expect(load(pem(rsa.publicKey))).toMatchObject({ alg: 'RS256' });

  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
  expect(() => load(pem(weak.publicKey))).toThrow(/must be a PEM public key/);
  const secret = ed25519.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  expect(() => load(secret)).toThrow(/must be a PEM public key/);
  expect(() => load('nonsense')).toThrow(/must be a PEM public key/);
});
```

- [ ] **Step 3: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/service-kit exec vitest run`
Expected: FAIL, `src/config.js` cannot be found.

- [ ] **Step 4: Implement it**

Create `packages/service-kit/src/config.ts`:

```ts
import { createPublicKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export interface Config {
  coreDatabaseUrl: string;
  publicUrl: string;
  jwtIssuer: string;
  /** Where the adopter's public keys come from. */
  jwtKeys: { url: URL } | { publicKey: KeyObject; alg: string };
  jwksMaxStaleSeconds: number;
  /** SHA-256 hashes of the accepted server keys. Empty when the server API is disabled. */
  serverKeyHashes: Buffer[];
  corsOrigins: string[];
  port: number;
  logLevel: string;
}

/** A problem the operator has to fix. Its message is safe to print. */
export class StartupError extends Error {
  override readonly name = 'StartupError';
}

const list = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

const required = (check: z.ZodType<string, string>) => z.string('is required').pipe(check);
const httpUrl = z.url({ protocol: /^https?$/, error: 'must be an http(s) URL' });

// Messages never include the value, because it may be a secret.
const variables = z.object({
  CORE_DATABASE_URL: required(
    z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' }),
  ),
  PUBLIC_URL: required(httpUrl),
  JWT_ISSUER: z.string('is required'),
  JWT_JWKS_URL: httpUrl.transform((url) => new URL(url)).optional(),
  JWT_PUBLIC_KEY: z.string().transform(parsePublicKey).optional(),
  SERVER_KEY_HASHES: list.pipe(
    z.array(
      z
        .string()
        .regex(/^[0-9a-f]{64}$/i, 'must contain SHA-256 hashes, 64 hexadecimal characters each')
        .transform((hash) => Buffer.from(hash, 'hex')),
    ),
  ),
  CORS_ORIGINS: list.pipe(
    z.array(z.string().refine(isOrigin, 'must contain origins such as https://app.example.com')),
  ),
  JWKS_MAX_STALE_SECONDS: z.coerce.number('must be a number').int().min(60).default(3600),
  PORT: z.coerce.number('must be a number').int().min(0).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

/** Reads the configuration, or throws a `StartupError` that lists every problem. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // Docker Compose passes unset variables as empty strings.
  const given = Object.fromEntries(Object.entries(env).filter(([, value]) => value));
  const result = variables.safeParse(given);
  const problems = (result.error?.issues ?? []).map(
    (issue) => `${String(issue.path[0])}: ${issue.message}`,
  );
  if (!given.JWT_JWKS_URL === !given.JWT_PUBLIC_KEY) {
    problems.push('JWT_JWKS_URL, JWT_PUBLIC_KEY: set exactly one of them');
  }
  const jwtKeys = result.data?.JWT_JWKS_URL
    ? { url: result.data.JWT_JWKS_URL }
    : result.data?.JWT_PUBLIC_KEY;
  if (!result.data || !jwtKeys || problems.length) {
    const lines = [...new Set(problems)].map((problem) => `- ${problem}`);
    throw new StartupError(['Invalid configuration:', ...lines].join('\n'));
  }
  const { data } = result;
  return {
    coreDatabaseUrl: data.CORE_DATABASE_URL,
    publicUrl: data.PUBLIC_URL,
    jwtIssuer: data.JWT_ISSUER,
    jwtKeys,
    jwksMaxStaleSeconds: data.JWKS_MAX_STALE_SECONDS,
    serverKeyHashes: data.SERVER_KEY_HASHES,
    corsOrigins: data.CORS_ORIGINS,
    port: data.PORT,
    logLevel: data.LOG_LEVEL,
  };
}

function isOrigin(value: string): boolean {
  return URL.canParse(value) && new URL(value).origin === value;
}

/** Accepts a PEM key, also with `\n` written out, as is common in .env files. */
function parsePublicKey(value: string, context: z.RefinementCtx) {
  const pem = value.replaceAll('\\n', '\n');
  try {
    // Node.js would silently derive the public key from a private one.
    if (pem.includes('PRIVATE KEY')) throw new Error();
    const publicKey = createPublicKey(pem);
    const alg = algorithmOf(publicKey);
    if (alg) return { publicKey, alg };
  } catch {
    // Reported below.
  }
  context.addIssue('must be a PEM public key: RSA of at least 2048 bits, P-256 or Ed25519');
  return z.NEVER;
}

function algorithmOf(key: KeyObject): string | undefined {
  const { modulusLength = 0, namedCurve } = key.asymmetricKeyDetails ?? {};
  if (key.asymmetricKeyType === 'rsa' && modulusLength >= 2048) return 'RS256';
  if (key.asymmetricKeyType === 'ec' && namedCurve === 'prime256v1') return 'ES256';
  if (key.asymmetricKeyType === 'ed25519') return 'EdDSA';
  return undefined;
}
```

- [ ] **Step 5: Run the test**

Run: `pnpm --filter @roomtree/service-kit exec vitest run`
Expected: PASS, 5 tests.

- [ ] **Step 6: Commit**

```bash
pnpm fix && pnpm typecheck
git add package.json packages/service-kit pnpm-lock.yaml
git commit -m "feat(service-kit): load configuration" -m "Refs #$ISSUE" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 3: Token verification

**Goal:** Turn a user token into verified claims, and keep working for an hour when the adopter's JWKS endpoint is down.

**Files:**
- Create: `packages/testing/src/tokens.ts`, `packages/service-kit/src/errors.ts`, `packages/service-kit/src/schemas.ts`, `packages/service-kit/src/keys.ts`, `packages/service-kit/src/tokens.ts`
- Modify: `packages/testing/package.json`, `packages/testing/src/index.ts`
- Test: `packages/service-kit/test/tokens.test.ts`

**Interfaces:**
- Consumes: `Config` (Task 2); `isUnavailable`, `isUnstorableText`, `CoreError`, `TokenClaims` from `core`.
- Produces:
  - `createTokenVerifier(config): VerifyToken`, where `VerifyToken = (token: string) => Promise<TokenClaims>`. It throws `HttpError` with `token_expired`, `invalid_token` or `service_unavailable`.
  - `HttpError(code: ErrorCode, options?)`, `ERRORS`, `problemSchema`, `handleError(error, request, reply)`, `handleNotFound(request, reply)`. Task 4 connects and tests the handlers.
  - from `schemas.ts`: `userId`, `externalId`, `name`, `email`, `avatarUrl`, `role`, `metadata`, `roomParams`, `userParams`, `pageQuery`, `pageOf(item)`, `noContent`, `roomSchema`, `memberSchema`, `userSchema`, `toRoomBody(room)`, `toRoomPage(page)`
  - from `@roomtree/testing`: `ISSUER`, `createIssuer(alg?)` giving `{ jwk, publicKeyPem, sign(claims?) }`, and `serveKeys(...keys)` giving `{ state, url, close() }`

- [ ] **Step 1: Add the test issuer**

Create `packages/testing/src/tokens.ts`:

```ts
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, exportSPKI, generateKeyPair, type JWK, SignJWT } from 'jose';

export const ISSUER = 'https://adopter.example.com';

/** Plays the adopter's backend: owns a key pair and signs tokens with it. */
export async function createIssuer(alg = 'ES256') {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const kid = randomUUID();
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' };
  return {
    jwk,
    publicKeyPem: await exportSPKI(publicKey),
    /** Signs a valid token. An override set to undefined removes the claim. */
    sign(claims: Record<string, unknown> = {}): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        iss: ISSUER,
        aud: 'roomtree',
        sub: 'ada',
        name: 'Ada',
        roomId: 'acme',
        iat: now,
        exp: now + 900,
        ...claims,
      })
        .setProtectedHeader({ alg, kid })
        .sign(privateKey);
    },
  };
}

export type Issuer = Awaited<ReturnType<typeof createIssuer>>;

/** Serves a JWKS that a test can change or break. */
export async function serveKeys(...keys: JWK[]) {
  const state = { keys, available: true, requests: 0 };
  const server = createServer((_request, response) => {
    state.requests += 1;
    response.statusCode = state.available ? 200 : 500;
    response.end(JSON.stringify({ keys: state.keys }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    state,
    url: new URL(`http://127.0.0.1:${port}/jwks.json`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
```

Modify `packages/testing/package.json`:

```diff
--- a/packages/testing/package.json
+++ b/packages/testing/package.json
@@ -14,6 +14,7 @@
   },
   "dependencies": {
     "@testcontainers/postgresql": "12.2.3",
+    "jose": "6.3.1",
     "pg": "8.23.1"
   },
   "devDependencies": {
```

Modify `packages/testing/src/index.ts`:

```diff
--- a/packages/testing/src/index.ts
+++ b/packages/testing/src/index.ts
@@ -1 +1,2 @@
 export { emptyDatabase } from './database.js';
+export { createIssuer, ISSUER, type Issuer, serveKeys } from './tokens.js';
```

Run: `pnpm install`

- [ ] **Step 2: Write the failing test**

Tests move the clock with `vi.setSystemTime` but do not fake timers, because that would stop real network requests.

Create `packages/service-kit/test/tokens.test.ts`:

```ts
import { createIssuer, ISSUER, serveKeys } from '@roomtree/testing';
import { SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createTokenVerifier } from '../src/tokens.js';

const issuer = await createIssuer();
let jwks: Awaited<ReturnType<typeof serveKeys>>;
beforeEach(async () => {
  jwks = await serveKeys(issuer.jwk);
});
afterEach(async () => {
  vi.useRealTimers();
  await jwks.close();
});

const verifier = () =>
  createTokenVerifier({
    jwtIssuer: ISSUER,
    jwtKeys: { url: jwks.url },
    jwksMaxStaleSeconds: 3600,
  });

const now = () => Math.floor(Date.now() / 1000);
/** Moves the clock without faking timers, which would stop network requests. */
const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

test('a valid token gives its claims, and null counts as missing', async () => {
  const token = await issuer.sign({ role: 'member', email: null, extra: 1 });
  expect(await verifier()(token)).toEqual({
    sub: 'ada',
    name: 'Ada',
    roomId: 'acme',
    iat: expect.any(Number),
    role: 'member',
  });
});

test.each(['RS256', 'ES256', 'EdDSA'])('%s is accepted', async (alg) => {
  const other = await createIssuer(alg);
  jwks.state.keys = [other.jwk];
  await expect(verifier()(await other.sign())).resolves.toMatchObject({ sub: 'ada' });
});

test.each([
  ['another issuer', { iss: 'https://evil.example.com' }],
  ['another audience', { aud: 'other' }],
  ['no expiry', { exp: undefined }],
  ['no issue time', { iat: undefined }],
  ['an issue time in the future', { iat: now() + 120 }],
  ['no subject', { sub: undefined }],
  ['no name', { name: undefined }],
  ['no room', { roomId: undefined }],
  ['an unknown role', { role: 'owner' }],
])('a token with %s is refused', async (_case, claims) => {
  const token = await issuer.sign(claims);
  await expect(verifier()(token)).rejects.toMatchObject({ code: 'invalid_token' });
});

test('an expired token has its own code, after a tolerance of 30 seconds', async () => {
  const verify = verifier();
  await expect(verify(await issuer.sign({ exp: now() - 20 }))).resolves.toBeDefined();
  await expect(verify(await issuer.sign({ exp: now() - 40 }))).rejects.toMatchObject({
    code: 'token_expired',
  });
});

test('disallowed algorithms, foreign signatures and garbage are refused', async () => {
  const claims = { iss: ISSUER, aud: 'roomtree', sub: 'a', name: 'A', roomId: 'r' };
  const hs256 = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', kid: issuer.jwk.kid as string })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(issuer.publicKeyPem));
  const none = new UnsecuredJWT(claims).setIssuedAt().setExpirationTime('5m').encode();
  const foreign = (await (await createIssuer()).sign()).split('.');
  const [header] = (await issuer.sign()).split('.');
  const forged = [header, foreign[1], foreign[2]].join('.');
  for (const token of [hs256, none, forged, 'garbage']) {
    await expect(verifier()(token)).rejects.toMatchObject({ code: 'invalid_token' });
  }
});

test('an unknown key triggers one refetch every 30 seconds', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  const rotated = await createIssuer();
  jwks.state.keys = [rotated.jwk];
  await expect(verify(await rotated.sign())).rejects.toMatchObject({ code: 'invalid_token' });
  expect(jwks.state.requests).toBe(1);
  advance(31);
  const token = await rotated.sign();
  await Promise.all([verify(token), verify(token), verify(token)]);
  expect(jwks.state.requests).toBe(2);
});

test('when the JWKS fails, the last keys work for an hour', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  jwks.state.available = false;
  advance(3000);
  await verify(await issuer.sign());
  await verify(await issuer.sign());
  await vi.waitFor(() => expect(jwks.state.requests).toBe(2));
  advance(700);
  await expect(verify(await issuer.sign())).rejects.toMatchObject({ code: 'service_unavailable' });
  jwks.state.available = true;
  await expect(verify(await issuer.sign())).resolves.toBeDefined();
});

test('unknown keys do not flood a failing JWKS', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  jwks.state.available = false;
  advance(31);
  const token = await (await createIssuer()).sign();
  await expect(verify(token)).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(verify(token)).rejects.toMatchObject({ code: 'invalid_token' });
  await expect(verify(await issuer.sign())).resolves.toBeDefined();
  expect(jwks.state.requests).toBe(2);
});

test('a removed key stops working after a background refresh', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  jwks.state.keys = [(await createIssuer()).jwk];
  advance(601);
  const token = await issuer.sign();
  await vi.waitFor(() => expect(verify(token)).rejects.toMatchObject({ code: 'invalid_token' }));
});
```

- [ ] **Step 3: Run it to make sure it fails**

Run: `pnpm build && pnpm --filter @roomtree/service-kit exec vitest run test/tokens.test.ts`
Expected: FAIL, `src/tokens.js` cannot be found.

- [ ] **Step 4: Define errors and schemas**

Create `packages/service-kit/src/errors.ts`:

```ts
import { CoreError, type CoreErrorCode, isUnavailable, isUnstorableText } from '@roomtree/core';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { z } from 'zod';

type KitErrorCode =
  | 'ambiguous_credentials'
  | 'bad_request'
  | 'credentials_required'
  | 'internal_error'
  | 'invalid_server_key'
  | 'invalid_token'
  | 'payload_too_large'
  | 'route_not_found'
  | 'service_unavailable'
  | 'token_expired'
  | 'unsupported_media_type'
  | 'validation_failed';

export type ErrorCode = CoreErrorCode | KitErrorCode;

/** Every error a client can receive. A new code in `core` does not compile until it is here. */
export const ERRORS: Record<ErrorCode, { status: number; title: string }> = {
  ambiguous_credentials: { status: 400, title: 'Send either a user token or a server key' },
  bad_request: { status: 400, title: 'The request is malformed' },
  contains_private_rooms: {
    status: 409,
    title: 'The branch contains private rooms you cannot access',
  },
  credentials_required: { status: 401, title: 'The credentials this route needs are missing' },
  external_id_conflict: { status: 409, title: 'The external ID is already in use' },
  external_id_not_allowed: { status: 403, title: 'Only the server key can set an external ID' },
  insufficient_role: { status: 403, title: 'Your role in this room does not allow this' },
  internal_error: { status: 500, title: 'Unexpected server error' },
  invalid_server_key: { status: 401, title: 'The server key is not valid' },
  invalid_token: { status: 401, title: 'The user token is not valid' },
  membership_not_found: { status: 404, title: 'This person is not a direct member of the room' },
  metadata_too_large: { status: 422, title: 'Metadata exceeds 16 KB' },
  payload_too_large: { status: 413, title: 'The request body is too large' },
  room_not_found: { status: 404, title: 'The room does not exist or is not accessible' },
  route_not_found: { status: 404, title: 'There is no such route' },
  service_not_found: { status: 404, title: 'The service is not in the directory' },
  service_unavailable: { status: 503, title: 'A dependency is unavailable, try again later' },
  space_cannot_be_private: { status: 422, title: 'A space cannot be private' },
  token_expired: { status: 401, title: 'The user token has expired' },
  token_room_not_found: { status: 403, title: 'The room in the token does not exist' },
  unsupported_media_type: { status: 415, title: 'Send the request body as application/json' },
  user_deleted: { status: 403, title: 'The user has been deleted' },
  user_disabled: { status: 403, title: 'The user is disabled' },
  user_not_found: { status: 404, title: 'The user does not exist' },
  user_not_in_space: { status: 422, title: 'This person has no access to any room in the space' },
  validation_failed: { status: 400, title: 'The request does not match the schema' },
};

export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.int(),
    code: z.string(),
    requestId: z.string(),
    errors: z.array(z.object({ field: z.string(), message: z.string() })).optional(),
  })
  .meta({ id: 'Problem' });

type FieldErrors = z.infer<typeof problemSchema>['errors'];

/** An expected failure raised by a service. `core` raises its own `CoreError`. */
export class HttpError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = 'HttpError';
    this.code = code;
  }
}

export function handleError(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  const code = codeOf(error);
  if (ERRORS[code].status >= 500) request.log.error({ err: error }, code);
  // Tells the adopter why a token was refused. The client only gets the code.
  if (code === 'invalid_token' && error.cause instanceof Error) {
    request.log.info({ reason: error.cause.message }, code);
  }
  return sendProblem(reply, code, fieldErrors(error));
}

export function handleNotFound(_request: FastifyRequest, reply: FastifyReply) {
  return sendProblem(reply, 'route_not_found');
}

function sendProblem(reply: FastifyReply, code: ErrorCode, errors?: FieldErrors) {
  const { status, title } = ERRORS[code];
  if (status === 401) reply.header('www-authenticate', 'Bearer');
  const body = {
    type: `urn:roomtree:error:${code}`,
    title,
    status,
    code,
    requestId: reply.request.id,
    ...(errors && { errors }),
  };
  // Serialized here, so that no response schema of the route applies to it.
  return reply
    .code(status)
    .header('content-type', 'application/problem+json')
    .serializer((payload: unknown) => JSON.stringify(payload))
    .send(body);
}

function codeOf(error: FastifyError): ErrorCode {
  if (error instanceof CoreError || error instanceof HttpError) return error.code;
  if (hasZodFastifySchemaValidationErrors(error)) return 'validation_failed';
  if (isUnavailable(error)) return 'service_unavailable';
  if (isUnstorableText(error)) return 'bad_request';
  // What remains with a 4xx status comes from Fastify itself.
  const { statusCode = 500 } = error;
  if (statusCode < 400 || statusCode >= 500) return 'internal_error';
  if (statusCode === 413) return 'payload_too_large';
  if (statusCode === 415) return 'unsupported_media_type';
  return 'bad_request';
}

function fieldErrors(error: FastifyError): FieldErrors {
  if (!hasZodFastifySchemaValidationErrors(error)) return undefined;
  return error.validation.map((issue) => ({
    field: issue.instancePath.split('/').filter(Boolean).join('.'),
    message: issue.message ?? 'Invalid value',
  }));
}
```

Create `packages/service-kit/src/schemas.ts`:

```ts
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

export const pageQuery = z.object({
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
```

- [ ] **Step 5: Implement verification**

Create `packages/service-kit/src/keys.ts`:

```ts
import { createLocalJWKSet, createRemoteJWKSet, errors, type JWTVerifyGetKey } from 'jose';
import { HttpError } from './errors.js';

const REFRESH_AFTER_MS = 10 * 60_000;
const RETRY_AFTER_MS = 30_000;

/**
 * Finds a token's key in the adopter's JWKS. `jose` caches the keys for `maxStaleSeconds`.
 * Refreshing them earlier, in the background, lets the service outlast an endpoint failure.
 */
export function remoteKeys(url: URL, maxStaleSeconds: number): JWTVerifyGetKey {
  const remote = createRemoteJWKSet(url, {
    cacheMaxAge: maxStaleSeconds * 1000,
    cooldownDuration: RETRY_AFTER_MS,
  });
  let refreshedAt = Date.now();
  let failedAt = Number.NEGATIVE_INFINITY;

  return async (header, token) => {
    if (remote.fresh && Date.now() - refreshedAt >= REFRESH_AFTER_MS) {
      refreshedAt = Date.now();
      remote.reload().catch(() => {
        failedAt = Date.now();
      });
    }
    // `jose` limits refetching for unknown keys only after a success, so failures are limited here.
    const cached = remote.fresh && Date.now() - failedAt < RETRY_AFTER_MS && remote.jwks();
    try {
      return await (cached ? createLocalJWKSet(cached) : remote)(header, token);
    } catch (cause) {
      const isAnswer =
        cause instanceof errors.JWKSNoMatchingKey ||
        cause instanceof errors.JWKSMultipleMatchingKeys ||
        cause instanceof errors.JOSENotSupported;
      if (isAnswer) throw cause;
      failedAt = Date.now();
      throw new HttpError('service_unavailable', { cause });
    }
  };
}
```

Create `packages/service-kit/src/tokens.ts`:

```ts
import type { TokenClaims } from '@roomtree/core';
import { errors, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Config } from './config.js';
import { HttpError } from './errors.js';
import { remoteKeys } from './keys.js';
import { avatarUrl, email, externalId, name, role, userId } from './schemas.js';

const ALGORITHMS = ['RS256', 'ES256', 'EdDSA'];
const AUDIENCE = 'roomtree';
const CLOCK_TOLERANCE_SECONDS = 30;

// Backends often send null for a value they do not have.
const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((value) => value ?? undefined);

const claimsSchema = z.object({
  sub: userId,
  roomId: externalId,
  name,
  iat: z.number().nonnegative(),
  role: optional(role),
  roomName: optional(name),
  email: optional(email),
  avatarUrl: optional(avatarUrl),
});

export type VerifyToken = (token: string) => Promise<TokenClaims>;

export function createTokenVerifier(
  config: Pick<Config, 'jwtIssuer' | 'jwtKeys' | 'jwksMaxStaleSeconds'>,
): VerifyToken {
  const { jwtKeys } = config;
  const algorithms = 'url' in jwtKeys ? ALGORITHMS : [jwtKeys.alg];
  const getKey: JWTVerifyGetKey =
    'url' in jwtKeys
      ? remoteKeys(jwtKeys.url, config.jwksMaxStaleSeconds)
      : async () => jwtKeys.publicKey;

  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, getKey, {
        algorithms,
        issuer: config.jwtIssuer,
        audience: AUDIENCE,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['exp', 'iat'],
      });
      const claims = claimsSchema.parse(payload);
      if (claims.iat > Date.now() / 1000 + CLOCK_TOLERANCE_SECONDS) {
        throw new errors.JWTInvalid('"iat" claim is in the future');
      }
      return claims;
    } catch (cause) {
      if (cause instanceof errors.JWTExpired) throw new HttpError('token_expired', { cause });
      if (cause instanceof errors.JOSEError || cause instanceof z.ZodError) {
        throw new HttpError('invalid_token', { cause });
      }
      throw cause;
    }
  };
}
```

- [ ] **Step 6: Run the test**

Run: `pnpm --filter @roomtree/service-kit exec vitest run`
Expected: PASS, 24 tests.

- [ ] **Step 7: Commit**

```bash
pnpm fix && pnpm typecheck
git add packages pnpm-lock.yaml
git commit -m "feat(service-kit): verify user tokens" -m "Refs #$ISSUE" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 4: HTTP server with authentication

**Goal:** Create a server that authenticates every route, answers errors as RFC 9457 and keeps sensitive data out of logs.

**Files:**
- Create: `packages/service-kit/src/auth.ts`, `packages/service-kit/src/logging.ts`, `packages/service-kit/src/openapi.ts`, `packages/service-kit/src/routes/health.ts`, `packages/service-kit/src/app.ts`
- Modify: `docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md` (section 10)
- Test: `packages/service-kit/test/helpers.ts`, `packages/service-kit/test/app.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `Config` (Task 2); `createTokenVerifier`, `HttpError`, `handleError`, `handleNotFound`, `problemSchema` (Task 3); `resolveIdentity`, `Actor`, `Identity` from `core`.
- Produces:
  - `createApp(options: AppOptions): Promise<FastifyInstance>`, ready for `inject` or `listen`; `AppOptions` is `{ name, version, config, db, routes?, logStream? }` and `routes` is a `FastifyPluginAsyncZod`
  - `Access = 'public' | 'user' | 'server' | 'any'`, required on every route as `config: { access }`
  - `request.actor: Actor` on every route that is not `public`; `identityOf(request): Identity` on `user` routes
  - `describeError(error)`, which is safe to log
  - test helpers `testApp(overrides?)` giving `{ app, db, issuer, call, as, asServer, close }`, `migratedDatabase()`, `baseEnv`, `SERVER_KEY`

- [ ] **Step 1: Write the test helpers and the failing test**

Create `packages/service-kit/test/helpers.ts`:

```ts
import { createHash } from 'node:crypto';
import { createDatabase, type Database, migrate } from '@roomtree/core';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { type AppOptions, createApp } from '../src/app.js';
import { type Config, loadConfig } from '../src/config.js';

export const SERVER_KEY = 'test-server-key';

export const baseEnv = {
  CORE_DATABASE_URL: 'postgres://unused',
  PUBLIC_URL: 'https://test.example.com',
  JWT_ISSUER: ISSUER,
  LOG_LEVEL: 'error',
  SERVER_KEY_HASHES: createHash('sha256').update(SERVER_KEY).digest('hex'),
};

export async function migratedDatabase(): Promise<Database> {
  const db = createDatabase(await emptyDatabase());
  await migrate(db);
  return db;
}

type Body = Record<string, unknown>;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** An app on its own database, with shortcuts for calling it as a user or as the server. */
export async function testApp(
  overrides: Partial<Omit<AppOptions, 'config'>> & { config?: Partial<Config> } = {},
) {
  const issuer = await createIssuer();
  const db = overrides.db ?? (await migratedDatabase());
  const config = loadConfig({ ...baseEnv, JWT_PUBLIC_KEY: issuer.publicKeyPem });
  const app = await createApp({
    name: 'test',
    version: '1.0.0',
    ...overrides,
    db,
    config: { ...config, ...overrides.config },
  });

  async function call(headers: Record<string, string>, method: Method, url: string, body?: Body) {
    const response = await app.inject({ method, url, headers, ...(body && { payload: body }) });
    return {
      status: response.statusCode,
      headers: response.headers,
      body: response.body ? response.json() : undefined,
    };
  }

  return {
    app,
    db,
    issuer,
    call,
    asServer: (method: Method, url: string, body?: Body) =>
      call({ 'x-roomtree-key': SERVER_KEY }, method, url, body),
    as: async (claims: Body, method: Method, url: string, body?: Body) =>
      call({ authorization: `Bearer ${await issuer.sign(claims)}` }, method, url, body),
    close: async () => {
      await app.close();
      await db.$client.end();
    },
  };
}

export type TestApp = Awaited<ReturnType<typeof testApp>>;
```

Create `packages/service-kit/test/app.test.ts`:

```ts
import { createDatabase, createSpace } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { identityOf } from '../src/auth.js';
import { migratedDatabase, SERVER_KEY, type TestApp, testApp } from './helpers.js';

const logs: string[] = [];
let kit: TestApp;
beforeAll(async () => {
  const db = await migratedDatabase();
  kit = await testApp({
    db,
    config: { corsOrigins: ['https://app.example.com'], logLevel: 'info' },
    logStream: { write: (line) => logs.push(line) },
    routes: async (app) => {
      app.get('/user', { config: { access: 'user' } }, async (request) => identityOf(request));
      app.get('/server', { config: { access: 'server' } }, async (request) => request.actor);
      app.get('/any/:id', { config: { access: 'any' } }, async (request) => request.actor);
      app.post(
        '/spaces',
        {
          config: { access: 'server' },
          schema: { body: z.strictObject({ name: z.string().min(1) }) },
        },
        async (request) => createSpace(db, request.body),
      );
      app.get('/fail', { config: { access: 'public' } }, async () => {
        throw new Error('internal details');
      });
      app.get(
        '/wrong',
        {
          config: { access: 'public' },
          schema: { response: { 200: z.object({ a: z.string() }) } },
        },
        async () => ({ b: 1 }) as never,
      );
    },
  });
});
afterAll(() => kit.close());

const bearer = async () => ({
  authorization: `Bearer ${await kit.issuer.sign({ role: 'admin' })}`,
});

test('errors follow RFC 9457', async () => {
  const response = await kit.call({}, 'GET', '/user');
  expect(response.headers).toMatchObject({
    'content-type': 'application/problem+json',
    'www-authenticate': 'Bearer',
  });
  expect(response.body).toEqual({
    type: 'urn:roomtree:error:credentials_required',
    title: 'The credentials this route needs are missing',
    status: 401,
    code: 'credentials_required',
    requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
});

test('each route accepts only its own kind of credentials', async () => {
  const token = await bearer();
  const key = { 'x-roomtree-key': SERVER_KEY };
  const code = async (headers: Record<string, string>, url: string) =>
    (await kit.call(headers, 'GET', url)).body?.code;

  expect((await kit.call(token, 'GET', '/user')).body.actor.userId).toBe('ada');
  expect((await kit.call(token, 'GET', '/any/x')).body).toMatchObject({ kind: 'user' });
  expect((await kit.call(key, 'GET', '/any/x')).body).toEqual({ kind: 'server' });
  expect((await kit.call(key, 'GET', '/server')).body).toEqual({ kind: 'server' });
  expect(await code(key, '/user')).toBe('credentials_required');
  expect(await code(token, '/server')).toBe('credentials_required');
  expect(await code({ ...token, ...key }, '/user')).toBe('ambiguous_credentials');
  expect(await code({ 'x-roomtree-key': 'wrong' }, '/server')).toBe('invalid_server_key');
  expect(await code({ authorization: 'Bearer x' }, '/user')).toBe('invalid_token');
  expect(await code({ authorization: 'Basic x' }, '/user')).toBe('credentials_required');
});

test('without configured keys, the server API is closed', async () => {
  const closed = await testApp({
    config: { serverKeyHashes: [] },
    routes: async (app) => {
      app.get('/server', { config: { access: 'server' } }, async () => 'open');
    },
  });
  expect(await closed.asServer('GET', '/server')).toMatchObject({ status: 401 });
  await closed.close();
});

test('a route that does not declare its access cannot be added', async () => {
  const routes: FastifyPluginAsyncZod = async (app) => {
    app.get('/forgotten', async () => 'open');
  };
  await expect(testApp({ db: kit.db, routes })).rejects.toThrow(/access is required/);
});

test('malformed requests get stable codes', async () => {
  const headers = { 'x-roomtree-key': SERVER_KEY };
  const post = async (payload: string, type = 'application/json') => {
    const response = await kit.app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { ...headers, 'content-type': type },
      payload,
    });
    return [response.statusCode, response.json().code];
  };
  expect(await post('{')).toEqual([400, 'bad_request']);
  expect(await post('a', 'text/plain')).toEqual([415, 'unsupported_media_type']);
  expect(await post(`"${'a'.repeat(1024 * 1024)}"`)).toEqual([413, 'payload_too_large']);
  expect(await post('{"name":"a\\u0000b"}')).toEqual([400, 'bad_request']);
  expect((await kit.call(headers, 'GET', '/any/%zz')).body.code).toBe('bad_request');
  expect((await kit.call({}, 'GET', '/nothing')).body.code).toBe('route_not_found');

  const invalid = await kit.call(headers, 'POST', '/spaces', { name: '', nmae: 'x' });
  expect(invalid).toMatchObject({ status: 400, body: { code: 'validation_failed' } });
  expect(invalid.body.errors.map((error: { field: string }) => error.field)).toContain('name');
});

test('CORS allows only configured origins, also on errors', async () => {
  const allowed = await kit.call({ origin: 'https://app.example.com' }, 'GET', '/user');
  expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
  const other = await kit.call({ origin: 'https://evil.example.com' }, 'GET', '/user');
  expect(other.headers['access-control-allow-origin']).toBeUndefined();
  const preflight = await kit.app.inject({
    method: 'OPTIONS',
    url: '/any/x',
    headers: {
      origin: 'https://app.example.com',
      'access-control-request-method': 'PATCH',
      'access-control-request-headers': 'authorization',
    },
  });
  expect(preflight.statusCode).toBe(204);
  expect(preflight.headers['access-control-allow-methods']).toContain('PATCH');
});

test('an unreachable database gives 503 and never access', async () => {
  const db = createDatabase('postgres://nobody@127.0.0.1:1/none');
  const down = await testApp({
    db,
    config: { logLevel: 'silent' },
    routes: async (app) => {
      app.get('/user', { config: { access: 'user' } }, async () => 'open');
    },
  });
  expect(await down.call({}, 'GET', '/health/live')).toMatchObject({ status: 200 });
  expect(await down.call({}, 'GET', '/health/ready')).toMatchObject({ status: 503 });
  expect(await down.as({}, 'GET', '/user')).toMatchObject({
    status: 503,
    body: { code: 'service_unavailable' },
  });
  await down.close();
  expect(await kit.call({}, 'GET', '/health/ready')).toMatchObject({ status: 200 });
});

test('internal failures reveal nothing to the client', async () => {
  for (const url of ['/fail', '/wrong']) {
    const { status, body } = await kit.call({}, 'GET', url);
    expect([status, body.code]).toEqual([500, 'internal_error']);
    expect(JSON.stringify(body)).not.toContain('details');
  }
});

test('logs carry the request ID and no tokens, keys or profile data', async () => {
  logs.length = 0;
  const secret = { sub: 'secret-sub', name: 'Secret Name', email: 'secret@example.com' };
  const token = await kit.issuer.sign({ ...secret, role: 'admin' });
  const headers = { authorization: `Bearer ${token}` };
  await kit.call(headers, 'GET', '/user');
  await kit.call(
    { authorization: `Bearer ${await kit.issuer.sign({ ...secret, aud: 'x' })}` },
    'GET',
    '/user',
  );
  await kit.asServer('GET', '/any/secret-sub');
  await kit.db.$client.query('alter table users rename to users_moved');
  const failed = await kit.call(headers, 'GET', '/user');
  await kit.db.$client.query('alter table users_moved rename to users');

  expect(failed.status).toBe(500);
  const output = logs.join('');
  expect(output).toContain(`"requestId":"${failed.body.requestId}"`);
  expect(output).toContain('Failed query');
  expect(output).toContain('unexpected \\"aud\\" claim value');
  expect(output).not.toMatch(/secret|ey[JK]/i);
  expect(output).not.toContain(SERVER_KEY);
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/service-kit exec vitest run test/app.test.ts`
Expected: FAIL, `src/auth.js` cannot be found.

- [ ] **Step 3: Implement authentication**

Create `packages/service-kit/src/auth.ts`:

```ts
import { createHash, timingSafeEqual } from 'node:crypto';
import { type Actor, type Database, type Identity, resolveIdentity } from '@roomtree/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { HttpError } from './errors.js';
import { createTokenVerifier } from './tokens.js';

/**
 * Who may call a route:
 * - `public`: anyone
 * - `user`: a user token
 * - `server`: the server key
 * - `any`: either of them
 */
export type Access = 'public' | 'user' | 'server' | 'any';

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    /** Set on every route that is not `public`. */
    actor: Actor;
    /** Set only for a user token. */
    identity: Identity | null;
  }
}

/** Authenticates every route added afterwards. A route without `config.access` is refused. */
export function addAuthentication(app: FastifyInstance, db: Database, config: Config): void {
  const verifyToken = createTokenVerifier(config);
  const actors = new WeakMap<FastifyRequest, Actor>();

  app.decorateRequest('identity', null);
  // Reading the actor of a public route is a programming error, so there is no default.
  app.decorateRequest('actor', {
    getter(this: FastifyRequest) {
      const actor = actors.get(this);
      if (!actor) throw new Error('A public route has no actor');
      return actor;
    },
  });

  app.addHook('onRoute', (route) => {
    if (!route.config?.access) throw new Error(`${route.url}: config.access is required`);
  });

  app.addHook('onRequest', async (request) => {
    const access = request.routeOptions.config.access;
    if (request.is404 || access === 'public') return;
    const { authorization } = request.headers;
    const key = request.headers['x-roomtree-key'];
    if (authorization !== undefined && key !== undefined) {
      throw new HttpError('ambiguous_credentials');
    }
    if (key !== undefined && access !== 'user') {
      if (!isServerKey(String(key), config.serverKeyHashes)) {
        throw new HttpError('invalid_server_key');
      }
      actors.set(request, { kind: 'server' });
      return;
    }
    const token = authorization?.match(/^Bearer +(\S+)$/i)?.[1];
    if (!token || access === 'server') throw new HttpError('credentials_required');
    request.identity = await resolveIdentity(db, await verifyToken(token));
    actors.set(request, request.identity.actor);
  });
}

/** The identity on a route with `access: 'user'`. */
export function identityOf(request: FastifyRequest): Identity {
  if (!request.identity) throw new Error('The route does not require a user token');
  return request.identity;
}

function isServerKey(key: string, hashes: Buffer[]): boolean {
  const actual = createHash('sha256').update(key).digest();
  // Compares with every hash, so the time does not depend on which one matches.
  return hashes.filter((hash) => timingSafeEqual(hash, actual)).length > 0;
}
```

- [ ] **Step 4: Implement logging, OpenAPI and health checks**

Create `packages/service-kit/src/logging.ts`:

```ts
import type { FastifyRequest } from 'fastify';

export interface ErrorDescription {
  type: string;
  message: string;
  stack: string;
  [key: string]: unknown;
}

/**
 * Describes an error without the data it carries: Drizzle puts query parameters in the
 * message, PostgreSQL puts row values in `detail`, and `jose` attaches the token's claims.
 */
export function describeError(error: unknown): ErrorDescription {
  if (!(error instanceof Error)) return { type: typeof error, message: '', stack: '' };
  const isQuery = 'query' in error;
  return {
    type: error.name,
    message: isQuery ? 'Failed query' : error.message,
    ...(isQuery && { query: error.query }),
    ...('code' in error && { code: error.code }),
    // Only the frames, because the first lines of a stack repeat the message.
    stack: error.stack?.match(/^ {4}at .+$/gm)?.join('\n') ?? '',
    ...(error.cause !== undefined && { cause: describeError(error.cause) }),
  };
}

export const serializers = {
  err: describeError,
  // The route pattern, because a URL can contain user IDs.
  req: (request: FastifyRequest) => ({
    method: request.method,
    route: request.routeOptions?.url,
  }),
};
```

Create `packages/service-kit/src/openapi.ts`:

```ts
import swagger from '@fastify/swagger';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import type { Access } from './auth.js';
import { problemSchema } from './errors.js';

const SECURITY: Record<Access, Record<string, string[]>[]> = {
  public: [],
  user: [{ userToken: [] }],
  server: [{ serverKey: [] }],
  any: [{ userToken: [] }, { serverKey: [] }],
};

const problem = {
  description: 'Error',
  content: { 'application/problem+json': { schema: problemSchema } },
};

/** Makes `app.swagger()` return the OpenAPI document of every route added afterwards. */
export async function addOpenApi(
  app: FastifyInstance,
  info: { title: string; version: string },
): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info,
      components: {
        securitySchemes: {
          userToken: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          serverKey: { type: 'apiKey', in: 'header', name: 'X-Roomtree-Key' },
        },
      },
    },
    transform: (document) => {
      const { schema, route } = document;
      const response = { ...(schema?.response as object), default: problem };
      const security = SECURITY[route.config?.access ?? 'public'];
      return jsonSchemaTransform({ ...document, schema: { ...schema, response, security } });
    },
    transformObject: jsonSchemaTransformObject,
  });
}
```

Create `packages/service-kit/src/routes/health.ts`:

```ts
import type { Database } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

export const healthRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  // Probes run every few seconds and would drown other logs.
  const options = {
    config: { access: 'public' },
    schema: { hide: true },
    logLevel: 'error',
  } as const;

  app.get('/health/live', options, async () => ({ status: 'ok' }));

  app.get('/health/ready', options, async () => {
    await db.$client.query('select 1');
    return { status: 'ok' };
  });
};
```

- [ ] **Step 5: Assemble the server**

The order matters: CORS comes before authentication, so that a browser can read a 401, and authentication comes before every route it protects.

Create `packages/service-kit/src/app.ts`:

```ts
import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import type { Database } from '@roomtree/core';
import Fastify, { type FastifyInstance, LogController } from 'fastify';
import {
  type FastifyPluginAsyncZod,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { addAuthentication } from './auth.js';
import type { Config } from './config.js';
import { handleError, handleNotFound } from './errors.js';
import { serializers } from './logging.js';
import { addOpenApi } from './openapi.js';
import { healthRoutes } from './routes/health.js';

export interface AppOptions {
  name: string;
  version: string;
  config: Config;
  db: Database;
  /** The routes that only this service has. */
  routes?: FastifyPluginAsyncZod | undefined;
  /** Where logs go. Standard output by default. */
  logStream?: { write(line: string): void } | undefined;
}

/** Creates the HTTP server with all common routes, without starting it. */
export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const { name, version, config, db, routes, logStream } = options;
  const app = Fastify({
    logger: {
      level: config.logLevel,
      base: { service: name },
      serializers,
      ...(logStream && { stream: logStream }),
    },
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    genReqId: () => randomUUID(),
    // Counted before decoding, where one character of a 255-character ID can take nine.
    routerOptions: { maxParamLength: 255 * 9 },
    frameworkErrors: handleError,
  });
  // Fastify accepts plain text by default; every body here is JSON.
  app.removeContentTypeParser('text/plain');
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(handleError);
  app.setNotFoundHandler(handleNotFound);

  // Before authentication, so that a browser can also read a 401 response.
  await app.register(cors, {
    origin: config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    maxAge: 600,
  });
  await addOpenApi(app, { title: `Roomtree ${name}`, version });
  addAuthentication(app, db, config);

  await app.register(healthRoutes, { db });
  // biome-ignore lint/nursery/noMisusedPromises: Fastify awaits its plugins.
  if (routes) await app.register(routes);
  await app.ready();
  return app;
}
```

- [ ] **Step 6: Run the test**

Run: `pnpm --filter @roomtree/service-kit exec vitest run test/app.test.ts`
Expected: PASS, 9 tests.

- [ ] **Step 7: Update section 10 of the spec**

Modify `docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md`:

```diff
--- a/docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md
+++ b/docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md
@@ -240,7 +240,7 @@ There are no foreign keys between databases, so services clean up their data bas
 
 ## 10. Errors and failures
 
-The format follows RFC 9457 (`application/problem+json`) with the fields `type`, `title`, `status`, `code` and `requestId`. Validation errors also include a list of fields.
+The format follows RFC 9457 (`application/problem+json`) with the fields `type`, `title`, `status`, `code` and `requestId`. `type` is `urn:roomtree:error:<code>`. Validation errors also include `errors`, a list of fields.
 
 | Status | Meaning |
 |---|---|
@@ -249,7 +249,9 @@ The format follows RFC 9457 (`application/problem+json`) with the fields `type`,
 | `403` | insufficient role, disabled or deleted user, invalid room in the token |
 | `404` | the resource does not exist or is not accessible; both look the same |
 | `409` | conflict |
+| `413`, `415` | request body too large, or not JSON |
 | `422` | well-formed request that cannot be carried out |
+| `500` | unexpected error, with no details for the client |
 | `503` | a dependency is unavailable |
 
 - **The `core` database is down:** `503`. A service never grants access without checking.
```

- [ ] **Step 8: Commit**

```bash
pnpm fix && pnpm typecheck
git add packages/service-kit docs pnpm-lock.yaml
git commit -m "feat(service-kit): add the HTTP server with authentication" -m "Refs #$ISSUE" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 5: Common routes

**Goal:** Expose every route from sections 7.1 and 7.2 of the spec, identically in every service.

**Files:**
- Create: `packages/service-kit/src/routes/rooms.ts`, `packages/service-kit/src/routes/members.ts`, `packages/service-kit/src/routes/spaces.ts`, `packages/service-kit/src/routes/users.ts`
- Modify: `packages/service-kit/src/app.ts`
- Test: `packages/service-kit/test/routes.test.ts`

**Interfaces:**
- Consumes: `request.actor`, `identityOf` (Task 4); schemas, `toRoomBody`, `toRoomPage` (Task 3); room, member and user operations from `core`.
- Produces: the plugins `roomRoutes`, `memberRoutes`, `spaceRoutes` and `userRoutes`, each registered with `{ db }`. `createApp` now includes them.

Handlers contain no permission checks. They pass `request.actor` to `core`, which decides. The exceptions are the functions that `core` documents as server only; their routes declare `access: 'server'`.

- [ ] **Step 1: Write the failing test**

Create `packages/service-kit/test/routes.test.ts`:

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestApp, testApp } from './helpers.js';

let kit: TestApp;
beforeAll(async () => {
  kit = await testApp();
});
afterAll(() => kit.close());

const MISSING = '019b0000-0000-7000-8000-000000000000';

test('a token alone is enough to list rooms and create a child room', async () => {
  const ada = { sub: 'ada', roomId: 'solo', role: 'member', roomName: 'Solo' };
  const list = await kit.as(ada, 'GET', '/v1/rooms');
  expect(list).toMatchObject({
    status: 200,
    body: { items: [{ name: 'Solo', type: 'space', role: 'member' }], nextCursor: null },
  });
  const space = list.body.items[0];
  const child = await kit.as(ada, 'POST', `/v1/rooms/${space.id}/children`, {
    name: 'General',
    metadata: { color: 'red' },
  });
  expect(child).toMatchObject({
    status: 201,
    body: { parentId: space.id, type: 'room', role: 'admin', metadata: { color: 'red' } },
  });
  expect(child.body.createdAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
  expect(await kit.as(ada, 'GET', `/v1/rooms/${space.id}/children`)).toMatchObject({
    body: { items: [{ id: child.body.id }] },
  });
  expect(await kit.as(ada, 'GET', '/v1/me')).toMatchObject({
    status: 200,
    body: { user: { id: 'ada', name: 'Ada' }, room: { id: space.id }, role: 'member' },
  });
});

test('a token without access to its room still gets a profile', async () => {
  await kit.asServer('POST', '/v1/spaces', { name: 'Closed', externalId: 'closed' });
  const response = await kit.as({ sub: 'guest', roomId: 'closed' }, 'GET', '/v1/me');
  expect(response).toMatchObject({
    status: 200,
    body: { user: { id: 'guest' }, room: null, role: null },
  });
  const unknown = await kit.as({ roomId: 'typo' }, 'GET', '/v1/me');
  expect(unknown).toMatchObject({ status: 403, body: { code: 'token_room_not_found' } });
});

test('a missing and an inaccessible room look the same', async () => {
  const space = (await kit.asServer('POST', '/v1/spaces', { name: 'S', externalId: 's' })).body;
  const other = (await kit.asServer('POST', '/v1/spaces', { name: 'Other' })).body;
  const secret = await kit.asServer('POST', `/v1/rooms/${space.id}/children`, {
    name: 'Secret',
    isPrivate: true,
  });
  const claims = { sub: 'eve', roomId: 's', role: 'admin' };
  const requests = [
    ['GET', ''],
    ['PATCH', '', { name: 'x' }],
    ['DELETE', ''],
    ['GET', '/children'],
    ['POST', '/children', { name: 'x' }],
    ['GET', '/members'],
    ['PUT', '/members/eve', { role: 'admin' }],
    ['DELETE', '/members/eve'],
  ] as const;
  for (const [method, path, body] of requests) {
    const answers = [];
    for (const id of [MISSING, 'not-a-uuid', secret.body.id, other.id]) {
      const { status, body: problem } = await kit.as(
        claims,
        method,
        `/v1/rooms/${id}${path}`,
        body,
      );
      answers.push({ status, ...problem, requestId: '' });
    }
    expect(answers[0]).toMatchObject({ status: 404, code: 'room_not_found' });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  }
});

test('rooms can be changed and deleted', async () => {
  const claims = { sub: 'ada', roomId: 'edit', role: 'admin' };
  const space = (await kit.as(claims, 'GET', '/v1/me')).body.room;
  const child = (await kit.as(claims, 'POST', `/v1/rooms/${space.id}/children`, { name: 'a' }))
    .body;
  const url = `/v1/rooms/${child.id}`;
  expect(await kit.as(claims, 'PATCH', url, { name: 'b', isPrivate: true })).toMatchObject({
    status: 200,
    body: { name: 'b', isPrivate: true },
  });
  expect(await kit.as(claims, 'PATCH', `/v1/rooms/${space.id}`, { isPrivate: true })).toMatchObject(
    { status: 422, body: { code: 'space_cannot_be_private' } },
  );
  expect(await kit.as(claims, 'DELETE', url)).toMatchObject({ status: 204, body: undefined });
  expect(await kit.as(claims, 'GET', url)).toMatchObject({ status: 404 });
  expect(await kit.as(claims, 'DELETE', `/v1/rooms/${space.id}`)).toMatchObject({
    status: 403,
    body: { code: 'insufficient_role' },
  });
});

test('a misspelled field and a claimed external ID are refused', async () => {
  const claims = { sub: 'ada', roomId: 'strict', role: 'admin' };
  const { id } = (await kit.as(claims, 'GET', '/v1/me')).body.room;
  const create = (body: Record<string, unknown>) =>
    kit.as(claims, 'POST', `/v1/rooms/${id}/children`, body);
  expect(await create({ name: 'a', private: true })).toMatchObject({
    status: 400,
    body: { code: 'validation_failed' },
  });
  expect(await create({ name: 'a', externalId: 'theirs' })).toMatchObject({
    status: 403,
    body: { code: 'external_id_not_allowed' },
  });
  expect(await create({ name: 'a', metadata: { big: 'x'.repeat(17_000) } })).toMatchObject({
    status: 422,
    body: { code: 'metadata_too_large' },
  });
});

test('members are managed by URL-encoded user ID, and only the server sees emails', async () => {
  const id = 'użytkownik/1@example.com';
  const user = `/v1/users/${encodeURIComponent(id)}`;
  const profile = { name: 'Jan', email: 'jan@example.com' };
  expect(await kit.asServer('PUT', user, profile)).toMatchObject({ status: 200, body: { id } });
  const space = (await kit.asServer('POST', '/v1/spaces', { name: 'M', externalId: 'm' })).body;
  const members = `/v1/rooms/${space.id}/members`;
  const member = `${members}/${encodeURIComponent(id)}`;

  expect(await kit.asServer('PUT', member, { role: 'member' })).toMatchObject({ status: 204 });
  const asServer = await kit.asServer('GET', members);
  expect(asServer.body.items).toEqual([
    { userId: id, avatarUrl: null, ...profile, role: 'member', directRole: 'member' },
  ]);
  const asUser = await kit.as({ sub: id, roomId: 'm', name: 'Jan' }, 'GET', members);
  expect(asUser.body.items[0]).not.toHaveProperty('email');

  expect(await kit.asServer('DELETE', member)).toMatchObject({ status: 204 });
  expect(await kit.asServer('DELETE', member)).toMatchObject({
    status: 404,
    body: { code: 'membership_not_found' },
  });
});

test('the server manages users', async () => {
  const claims = { sub: 'dan', name: 'Dan', roomId: 'users', role: 'member' };
  await kit.as(claims, 'GET', '/v1/me');
  await kit.asServer('PUT', '/v1/users/dan', { name: 'Dan', disabled: true });
  expect(await kit.asServer('GET', '/v1/users/dan')).toMatchObject({ body: { disabled: true } });
  expect(await kit.as(claims, 'GET', '/v1/me')).toMatchObject({
    status: 403,
    body: { code: 'user_disabled' },
  });
  expect(await kit.asServer('DELETE', '/v1/users/dan')).toMatchObject({ status: 204 });
  expect(await kit.asServer('GET', '/v1/users/dan')).toMatchObject({ status: 404 });
  expect(await kit.as(claims, 'GET', '/v1/me')).toMatchObject({ body: { code: 'user_deleted' } });
});

test('spaces are listed page by page and found by external ID', async () => {
  for (const externalId of ['p1', 'p2', 'p3']) {
    await kit.asServer('POST', '/v1/spaces', { name: externalId, externalId });
  }
  expect(await kit.asServer('POST', '/v1/spaces', { name: 'p', externalId: 'p1' })).toMatchObject({
    status: 409,
    body: { code: 'external_id_conflict' },
  });
  const found = await kit.asServer('GET', '/v1/spaces?externalId=p2');
  expect(found.body.items).toHaveLength(1);
  const first = (await kit.asServer('GET', '/v1/spaces?limit=2')).body;
  expect(first.items).toHaveLength(2);
  const second = (await kit.asServer('GET', `/v1/spaces?limit=2&cursor=${first.nextCursor}`)).body;
  expect(second.items[0].id).not.toBe(first.items[1].id);
  expect(await kit.asServer('GET', '/v1/spaces?limit=201')).toMatchObject({ status: 400 });
});

test('OpenAPI describes every route, its credentials and errors', () => {
  const document = kit.app.swagger() as unknown as {
    paths: Record<
      string,
      Record<string, { operationId: string; security: unknown; responses: object }>
    >;
    components: { schemas: object };
  };
  expect(Object.keys(document.paths)).not.toContain('/health/live');
  expect(document.paths['/v1/spaces']?.post?.security).toEqual([{ serverKey: [] }]);
  expect(document.paths['/v1/me']?.get?.security).toEqual([{ userToken: [] }]);
  expect(document.paths['/v1/rooms/{id}']?.delete?.responses).toHaveProperty('default');
  expect(Object.keys(document.components.schemas)).toEqual(
    expect.arrayContaining(['Room', 'Member', 'User', 'Problem']),
  );
  expect(JSON.stringify(document)).toContain('#/components/schemas/Room');
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/service-kit exec vitest run test/routes.test.ts`
Expected: FAIL, responses have status 404.

- [ ] **Step 3: Implement the routes**

Create `packages/service-kit/src/routes/rooms.ts`:

```ts
import {
  CoreError,
  createChild,
  type Database,
  deleteRoom,
  getRoom,
  getUser,
  listChildren,
  listEntryRooms,
  updateRoom,
} from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { identityOf } from '../auth.js';
import {
  externalId,
  metadata,
  name,
  noContent,
  pageOf,
  pageQuery,
  role,
  roomParams,
  roomSchema,
  toRoomBody,
  toRoomPage,
  userId,
  userSchema,
} from '../schemas.js';

const MAX_INITIAL_MEMBERS = 100;

// Unknown fields are refused: a misspelled `isPrivate` must not create a public room.
const childBody = z.strictObject({
  name,
  type: z.enum(['room', 'thread']).default('room'),
  isPrivate: z.boolean().default(false),
  metadata: metadata.optional(),
  externalId: externalId.optional().describe('Server key only'),
  members: z.array(z.strictObject({ userId, role })).max(MAX_INITIAL_MEMBERS).optional(),
});

const patchBody = z.strictObject({
  name: name.optional(),
  isPrivate: z.boolean().optional(),
  metadata: metadata.optional().describe('Replaces the stored object'),
});

export const roomRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.get(
    '/v1/me',
    {
      config: { access: 'user' },
      schema: {
        operationId: 'getMe',
        summary: 'The profile, starting room and role of the token owner',
        response: {
          200: z.object({
            user: userSchema,
            room: roomSchema.nullable(),
            role: role.nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { actor, roomId } = identityOf(request);
      const user = await getUser(db, actor.userId);
      const room = await getRoom(db, actor, roomId).catch((error) => {
        if (error instanceof CoreError && error.code === 'room_not_found') return null;
        throw error;
      });
      return { user, room: room && toRoomBody(room), role: room?.role ?? null };
    },
  );

  app.get(
    '/v1/rooms',
    {
      config: { access: 'user' },
      schema: {
        operationId: 'listRooms',
        summary: 'Accessible rooms whose parent is inaccessible or absent',
        querystring: pageQuery,
        response: { 200: pageOf(roomSchema) },
      },
    },
    async (request) =>
      toRoomPage(await listEntryRooms(db, identityOf(request).actor, request.query)),
  );

  app.get(
    '/v1/rooms/:id',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'getRoom',
        summary: 'Room details',
        params: roomParams,
        response: { 200: roomSchema },
      },
    },
    async (request) => toRoomBody(await getRoom(db, request.actor, request.params.id)),
  );

  app.get(
    '/v1/rooms/:id/children',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'listChildren',
        summary: 'Accessible direct child rooms',
        params: roomParams,
        querystring: pageQuery,
        response: { 200: pageOf(roomSchema) },
      },
    },
    async (request) =>
      toRoomPage(await listChildren(db, request.actor, request.params.id, request.query)),
  );

  app.post(
    '/v1/rooms/:id/children',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'createChild',
        summary: 'Create a child room',
        params: roomParams,
        body: childBody,
        response: { 201: roomSchema },
      },
    },
    async (request, reply) => {
      const room = await createChild(db, request.actor, request.params.id, request.body);
      return reply.code(201).send(toRoomBody(room));
    },
  );

  app.patch(
    '/v1/rooms/:id',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'updateRoom',
        summary: 'Change the name, privacy or metadata',
        params: roomParams,
        body: patchBody,
        response: { 200: roomSchema },
      },
    },
    async (request) =>
      toRoomBody(await updateRoom(db, request.actor, request.params.id, request.body)),
  );

  app.delete(
    '/v1/rooms/:id',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'deleteRoom',
        summary: 'Permanently delete a room with everything below it',
        params: roomParams,
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      await deleteRoom(db, request.actor, request.params.id);
      return reply.code(204).send();
    },
  );
};
```

Create `packages/service-kit/src/routes/members.ts`:

```ts
import { type Database, listMembers, putMember, removeMember } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  memberSchema,
  noContent,
  pageOf,
  pageQuery,
  role,
  roomParams,
  userParams,
} from '../schemas.js';

const memberParams = roomParams.extend(userParams.shape);

export const memberRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.get(
    '/v1/rooms/:id/members',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'listMembers',
        summary: 'Direct and inherited members; emails only with the server key',
        params: roomParams,
        querystring: pageQuery,
        response: { 200: pageOf(memberSchema) },
      },
    },
    (request) => listMembers(db, request.actor, request.params.id, request.query),
  );

  app.put(
    '/v1/rooms/:id/members/:userId',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'putMember',
        summary: 'Add a member or change their role',
        params: memberParams,
        body: z.strictObject({ role }),
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      const { id, userId } = request.params;
      await putMember(db, request.actor, id, userId, request.body.role);
      return reply.code(204).send();
    },
  );

  app.delete(
    '/v1/rooms/:id/members/:userId',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'removeMember',
        summary: 'Remove a direct membership',
        params: memberParams,
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      await removeMember(db, request.actor, request.params.id, request.params.userId);
      return reply.code(204).send();
    },
  );
};
```

Create `packages/service-kit/src/routes/spaces.ts`:

```ts
import { createSpace, type Database, listSpaces } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  externalId,
  metadata,
  name,
  pageOf,
  pageQuery,
  roomSchema,
  toRoomBody,
  toRoomPage,
} from '../schemas.js';

export const spaceRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.post(
    '/v1/spaces',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'createSpace',
        summary: 'Create a space',
        body: z.strictObject({
          name,
          externalId: externalId.optional(),
          metadata: metadata.optional(),
        }),
        response: { 201: roomSchema },
      },
    },
    async (request, reply) => reply.code(201).send(toRoomBody(await createSpace(db, request.body))),
  );

  app.get(
    '/v1/spaces',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'listSpaces',
        summary: 'List spaces',
        querystring: pageQuery.extend({ externalId: externalId.optional() }),
        response: { 200: pageOf(roomSchema) },
      },
    },
    async (request) => toRoomPage(await listSpaces(db, request.query)),
  );
};
```

Create `packages/service-kit/src/routes/users.ts`:

```ts
import { type Database, deleteUser, getUser, putUser } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { avatarUrl, email, name, noContent, userParams, userSchema } from '../schemas.js';

export const userRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.put(
    '/v1/users/:userId',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'putUser',
        summary: 'Create, replace, disable or restore a user; omitted fields are cleared',
        params: userParams,
        body: z.strictObject({
          name,
          email: email.nullish(),
          avatarUrl: avatarUrl.nullish(),
          disabled: z.boolean().default(false),
        }),
        response: { 200: userSchema },
      },
    },
    (request) => putUser(db, request.params.userId, request.body),
  );

  app.get(
    '/v1/users/:userId',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'getUser',
        summary: 'Profile and state of a user',
        params: userParams,
        response: { 200: userSchema },
      },
    },
    (request) => getUser(db, request.params.userId),
  );

  app.delete(
    '/v1/users/:userId',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'deleteUser',
        summary: 'Erase the profile and memberships of a user',
        params: userParams,
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      await deleteUser(db, request.params.userId);
      return reply.code(204).send();
    },
  );
};
```

- [ ] **Step 4: Register them**

Modify `packages/service-kit/src/app.ts`:

```diff
--- a/packages/service-kit/src/app.ts
+++ b/packages/service-kit/src/app.ts
@@ -13,6 +13,10 @@ import { handleError, handleNotFound } from './errors.js';
 import { serializers } from './logging.js';
 import { addOpenApi } from './openapi.js';
 import { healthRoutes } from './routes/health.js';
+import { memberRoutes } from './routes/members.js';
+import { roomRoutes } from './routes/rooms.js';
+import { spaceRoutes } from './routes/spaces.js';
+import { userRoutes } from './routes/users.js';
 
 export interface AppOptions {
   name: string;
@@ -58,6 +62,10 @@ export async function createApp(options: AppOptions): Promise<FastifyInstance> {
   addAuthentication(app, db, config);
 
   await app.register(healthRoutes, { db });
+  await app.register(roomRoutes, { db });
+  await app.register(memberRoutes, { db });
+  await app.register(spaceRoutes, { db });
+  await app.register(userRoutes, { db });
   // biome-ignore lint/nursery/noMisusedPromises: Fastify awaits its plugins.
   if (routes) await app.register(routes);
   await app.ready();
```

- [ ] **Step 5: Run all tests**

Run: `pnpm --filter @roomtree/service-kit exec vitest run`
Expected: PASS, 42 tests.

- [ ] **Step 6: Commit**

```bash
pnpm fix && pnpm typecheck
git add packages/service-kit pnpm-lock.yaml
git commit -m "feat(service-kit): add the common routes" -m "Refs #$ISSUE" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 6: Running a service

**Goal:** Start a service only on a valid configuration and a migrated schema, keep it in the directory and stop it cleanly.

**Files:**
- Create: `packages/service-kit/src/service.ts`, `packages/service-kit/src/index.ts`, `packages/service-kit/README.md`
- Test: `packages/service-kit/test/service.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `StartupError` (Task 2); `createApp`, `describeError` (Task 4); `getSchemaState`, `heartbeat`, `HEARTBEAT_INTERVAL_MS` from `core`.
- Produces: `startService(options: ServiceOptions, env): Promise<RunningService>` and `runService(options: ServiceOptions): Promise<void>`, where `ServiceOptions` is `{ name, version, routes? }` with `routes: (db: Database) => FastifyPluginAsyncZod`, and `RunningService` is `{ port, close() }`. The package exports these with `createApp`, `loadConfig`, `HttpError`, `ERRORS`, `noContent` and `pageOf`.

- [ ] **Step 1: Write the failing test**

Create `packages/service-kit/test/service.test.ts`:

```ts
import { createDatabase, listServices, migrate } from '@roomtree/core';
import { createIssuer, emptyDatabase } from '@roomtree/testing';
import { expect, test, vi } from 'vitest';
import { startService } from '../src/service.js';
import { baseEnv } from './helpers.js';

const options = { name: 'chat', version: '1.2.3' };

test('a service refuses to start until the schema is migrated, then joins the directory', async () => {
  const url = await emptyDatabase();
  const { publicKeyPem } = await createIssuer();
  const env = { ...baseEnv, CORE_DATABASE_URL: url, JWT_PUBLIC_KEY: publicKeyPem, PORT: '0' };
  await expect(startService(options, env)).rejects.toThrow(/Run roomtree-core-migrate first/);

  const db = createDatabase(url);
  await migrate(db);
  const service = await startService(options, env);
  const health = await fetch(`http://127.0.0.1:${service.port}/health/ready`);
  expect(health.status).toBe(200);
  await vi.waitFor(async () =>
    expect(await listServices(db)).toEqual([
      { ...options, publicUrl: env.PUBLIC_URL, state: 'available' },
    ]),
  );
  await service.close();
  await expect(fetch(`http://127.0.0.1:${service.port}/health/live`)).rejects.toThrow();
  await db.$client.end();
});

test('invalid configuration stops the service before it connects', async () => {
  await expect(startService(options, {})).rejects.toThrow(/CORE_DATABASE_URL: is required/);
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/service-kit exec vitest run test/service.test.ts`
Expected: FAIL, `src/service.js` cannot be found.

- [ ] **Step 3: Implement it**

Create `packages/service-kit/src/service.ts`:

```ts
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createDatabase,
  type Database,
  getSchemaState,
  HEARTBEAT_INTERVAL_MS,
  heartbeat,
  type ServiceRegistration,
} from '@roomtree/core';
import type { FastifyBaseLogger } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { createApp } from './app.js';
import { loadConfig, StartupError } from './config.js';
import { describeError } from './logging.js';

export interface ServiceOptions {
  /** Identifies the service in the directory. Replicas share it. */
  name: string;
  version: string;
  /** The routes that only this service has. */
  routes?: ((db: Database) => FastifyPluginAsyncZod) | undefined;
}

export interface RunningService {
  port: number;
  /** Finishes the requests in progress, then disconnects from the database. */
  close(): Promise<void>;
}

/** Checks the configuration and schema, starts listening and joins the directory. */
export async function startService(
  options: ServiceOptions,
  env: NodeJS.ProcessEnv,
): Promise<RunningService> {
  const { name, version, routes } = options;
  const config = loadConfig(env);
  const db = createDatabase(config.coreDatabaseUrl);
  try {
    const schema = await getSchemaState(db);
    if (schema === 'outdated') {
      throw new StartupError('The core schema is outdated. Run roomtree-core-migrate first.');
    }
    const app = await createApp({ name, version, config, db, routes: routes?.(db) });
    if (schema === 'newer') app.log.warn('The core schema is newer than this service');
    await app.listen({ host: '0.0.0.0', port: config.port });
    const leave = joinDirectory(db, { name, version, publicUrl: config.publicUrl }, app.log);
    return {
      port: (app.server.address() as AddressInfo).port,
      close: async () => {
        await app.close();
        await leave();
        await db.$client.end();
      },
    };
  } catch (error) {
    await db.$client.end();
    throw error;
  }
}

/** Runs a service as the main program of a container. */
export async function runService(options: ServiceOptions): Promise<void> {
  try {
    const service = await startService(options, process.env);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => void service.close());
    }
  } catch (error) {
    const expected = error instanceof StartupError;
    console.error(expected ? error.message : JSON.stringify(describeError(error)));
    process.exitCode = 1;
  }
}

/** Reports the service as available until the returned function is called. */
function joinDirectory(db: Database, service: ServiceRegistration, log: FastifyBaseLogger) {
  const controller = new AbortController();
  const { signal } = controller;
  const loop = async () => {
    while (!signal.aborted) {
      await heartbeat(db, service).catch((err) => log.warn({ err }, 'The heartbeat failed'));
      await sleep(HEARTBEAT_INTERVAL_MS, undefined, { signal }).catch(() => {});
    }
  };
  const done = loop();
  return () => {
    controller.abort();
    return done;
  };
}
```

Create `packages/service-kit/src/index.ts`:

```ts
export { type AppOptions, createApp } from './app.js';
export type { Access } from './auth.js';
export { type Config, loadConfig } from './config.js';
export { ERRORS, type ErrorCode, HttpError } from './errors.js';
export { noContent, pageOf } from './schemas.js';
export { type RunningService, runService, type ServiceOptions, startService } from './service.js';
```

- [ ] **Step 4: Run all tests**

Run: `pnpm --filter @roomtree/service-kit exec vitest run`
Expected: PASS, 44 tests.

- [ ] **Step 5: Document the package**

Create `packages/service-kit/README.md`:

````markdown
# @roomtree/service-kit

The HTTP server shared by all Roomtree services: configuration, authentication, the common
routes, errors, logs, OpenAPI, health checks and the service directory heartbeat.

## Usage

```ts
import { runService } from '@roomtree/service-kit';

await runService({
  name: 'chat',
  version: '1.0.0',
  routes: (db) => async (app) => {
    app.get('/v1/hello', { config: { access: 'user' } }, async (request) => request.actor);
  },
});
```

The service refuses to start when its configuration is invalid or when the `core` schema is
outdated. It never migrates that schema: run `roomtree-core-migrate` first.

## Rules worth knowing

- Every route declares `config.access`: `public`, `user`, `server` or `any`. A route without it
  stops the service from starting.
- `request.actor` is who performs the request. Pass it to `@roomtree/core`, which checks roles.
- Throw `HttpError` or let a `CoreError` through. Both become `application/problem+json`.
- A new error code needs a status and a title in `src/errors.ts`.
- Request bodies use `z.strictObject`, so that a misspelled field is an error.
- Never log a request body, a token or a user's profile.

## Configuration

See section 12 of the [foundation design](../../docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md).
To create a server key and the hash for `SERVER_KEY_HASHES`:

```sh
KEY=$(openssl rand -hex 32)
printf %s "$KEY" | openssl dgst -sha256 -r | cut -d ' ' -f 1
```
````

- [ ] **Step 6: Commit**

```bash
pnpm fix && pnpm typecheck
git add packages/service-kit pnpm-lock.yaml
git commit -m "feat(service-kit): run a service and keep it in the directory" -m "Refs #$ISSUE" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 7: The dashboard container

**Goal:** Ship the first container: the service directory, together with the migration command.

**Files:**
- Create: `apps/dashboard/package.json`, `apps/dashboard/tsconfig.json`, `apps/dashboard/tsconfig.build.json`, `apps/dashboard/vitest.config.ts`, `apps/dashboard/src/routes.ts`, `apps/dashboard/src/main.ts`, `apps/dashboard/Dockerfile`, `apps/dashboard/README.md`, `.dockerignore`
- Test: `apps/dashboard/test/directory.test.ts`

**Interfaces:**
- Consumes: `runService`, `createApp`, `loadConfig`, `pageOf`, `noContent` (Task 6); `createIssuer`, `emptyDatabase`, `ISSUER` from `@roomtree/testing`; `listServices`, `removeService`, `heartbeat` from `core`.
- Produces: `directoryRoutes(db: Database): FastifyPluginAsyncZod`, and an image that 1C uses for both the dashboard and the migration job.

- [ ] **Step 1: Create the package**

Create `apps/dashboard/package.json`:

```json
{
  "name": "@roomtree/dashboard",
  "version": "0.0.0",
  "private": true,
  "description": "Directory of the Roomtree services in an installation",
  "license": "Apache-2.0",
  "type": "module",
  "files": [
    "dist"
  ],
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "start": "node dist/main.js",
    "test": "vitest run",
    "typecheck": "tsc -p tsconfig.json"
  },
  "dependencies": {
    "@roomtree/core": "workspace:*",
    "@roomtree/service-kit": "workspace:*",
    "fastify-type-provider-zod": "7.0.0",
    "zod": "4.6.7"
  },
  "devDependencies": {
    "@roomtree/testing": "workspace:*"
  }
}
```

Create `apps/dashboard/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "noEmit": true },
  "include": ["src", "test", "vitest.config.ts"]
}
```

Create `apps/dashboard/tsconfig.build.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

Create `apps/dashboard/vitest.config.ts`:

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: '@roomtree/testing/global-setup',
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
```

Run: `pnpm install && pnpm --filter "@roomtree/dashboard^..." build`

- [ ] **Step 2: Write the failing test**

Create `apps/dashboard/test/directory.test.ts`:

```ts
import { createHash } from 'node:crypto';
import { createDatabase, type Database, heartbeat, migrate } from '@roomtree/core';
import { createApp, loadConfig } from '@roomtree/service-kit';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { directoryRoutes } from '../src/routes.js';

const KEY = 'test-server-key';
const issuer = await createIssuer();
let db: Database;
let app: Awaited<ReturnType<typeof createApp>>;
beforeAll(async () => {
  const url = await emptyDatabase();
  db = createDatabase(url);
  await migrate(db);
  const config = loadConfig({
    CORE_DATABASE_URL: url,
    PUBLIC_URL: 'https://dashboard.example.com',
    JWT_ISSUER: ISSUER,
    JWT_PUBLIC_KEY: issuer.publicKeyPem,
    SERVER_KEY_HASHES: createHash('sha256').update(KEY).digest('hex'),
    LOG_LEVEL: 'error',
  });
  const routes = directoryRoutes(db);
  app = await createApp({ name: 'dashboard', version: '1.0.0', config, db, routes });
});
afterAll(async () => {
  await app.close();
  await db.$client.end();
});

test('users see the directory, and only the server removes services', async () => {
  const chat = { name: 'chat', publicUrl: 'https://chat.example.com', version: '1.0.0' };
  await heartbeat(db, chat);
  const user = { authorization: `Bearer ${await issuer.sign({ role: 'viewer' })}` };
  const server = { 'x-roomtree-key': KEY };

  const list = await app.inject({ url: '/v1/services', headers: user });
  expect(list.statusCode).toBe(200);
  expect(list.json()).toEqual({ items: [{ ...chat, state: 'available' }], nextCursor: null });

  const remove = { method: 'DELETE', url: '/v1/services/chat' } as const;
  expect((await app.inject({ ...remove, headers: user })).statusCode).toBe(401);
  expect((await app.inject({ ...remove, headers: server })).statusCode).toBe(204);
  const again = await app.inject({ ...remove, headers: server });
  expect(again.json()).toMatchObject({ status: 404, code: 'service_not_found' });
});
```

- [ ] **Step 3: Run it to make sure it fails**

Run: `pnpm --filter @roomtree/dashboard exec vitest run`
Expected: FAIL, `src/routes.js` cannot be found.

- [ ] **Step 4: Implement it**

Create `apps/dashboard/src/routes.ts`:

```ts
import { type Database, listServices, removeService } from '@roomtree/core';
import { noContent, pageOf } from '@roomtree/service-kit';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

const serviceSchema = z
  .object({
    name: z.string(),
    publicUrl: z.string(),
    version: z.string(),
    state: z.enum(['available', 'unavailable']),
  })
  .meta({ id: 'Service' });

export function directoryRoutes(db: Database): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/v1/services',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'listServices',
          summary: 'Services of this installation; always a single page',
          response: { 200: pageOf(serviceSchema) },
        },
      },
      async () => ({ items: await listServices(db), nextCursor: null }),
    );

    app.delete(
      '/v1/services/:name',
      {
        config: { access: 'server' },
        schema: {
          operationId: 'removeService',
          summary: 'Remove an uninstalled service from the directory',
          params: z.object({ name: z.string() }),
          response: { 204: noContent },
        },
      },
      async (request, reply) => {
        await removeService(db, request.params.name);
        return reply.code(204).send();
      },
    );
  };
}
```

Create `apps/dashboard/src/main.ts`:

```ts
import { readFileSync } from 'node:fs';
import { runService } from '@roomtree/service-kit';
import { directoryRoutes } from './routes.js';

const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const { version } = JSON.parse(manifest) as { version: string };

await runService({ name: 'dashboard', version, routes: directoryRoutes });
```

- [ ] **Step 5: Run the test**

Run: `pnpm --filter @roomtree/dashboard exec vitest run`
Expected: PASS, 1 test.

- [ ] **Step 6: Create the image**

`pnpm deploy` copies the dashboard with its production dependencies. It does not link the `roomtree-core-migrate` command, so containers call the file behind it.

Create `apps/dashboard/Dockerfile`:

```dockerfile
# Build from the repository root: docker build -f apps/dashboard/Dockerfile .
FROM node:24-alpine AS build
RUN npm install --global pnpm@10.33.2
WORKDIR /repo
COPY . .
# Scripts are skipped because the Git hooks are not needed here.
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter "@roomtree/dashboard..." build
RUN pnpm --filter @roomtree/dashboard deploy --prod --legacy --ignore-scripts /out

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out ./
COPY LICENSE ./
USER node
EXPOSE 3000
HEALTHCHECK CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health/live" || exit 1
CMD ["node", "dist/main.js"]
```

Create `.dockerignore`:

```text
**/node_modules
**/dist
**/.env*
.git
docs
```

Create `apps/dashboard/README.md`:

````markdown
# Roomtree dashboard

The directory of the services in an installation. It adds two routes to the common ones:

| Endpoint                     | Action                           | Access       |
| ---------------------------- | -------------------------------- | ------------ |
| `GET /v1/services`           | name, address, version and state | token or key |
| `DELETE /v1/services/{name}` | remove an uninstalled service    | key          |

It uses only the shared `core` database. Adopters who store service addresses in their own
configuration do not need it.

## Container

Build it from the repository root:

```sh
docker build -t roomtree-dashboard -f apps/dashboard/Dockerfile .
```

The image also contains the migration command. Run it once per deployment, before any service:

```sh
docker run --rm -e CORE_DATABASE_URL roomtree-dashboard \
  node node_modules/@roomtree/core/dist/migrate-cli.js
```
````

- [ ] **Step 7: Check the image**

Save this as `smoke.sh` outside the repository. It removes its own containers when it ends.

```bash
IMAGE=$1
RUN=roomtree-smoke-$$
trap 'docker rm -f $RUN-db $RUN-app >/dev/null 2>&1; docker network rm $RUN >/dev/null 2>&1' EXIT
docker network create $RUN >/dev/null
docker run -d --name $RUN-db --network $RUN -e POSTGRES_PASSWORD=test postgres:17-alpine >/dev/null
for _ in $(seq 40); do docker exec $RUN-db pg_isready -h 127.0.0.1 -q && break; sleep 0.5; done
PEM=$(openssl genpkey -algorithm ed25519 | openssl pkey -pubout)
set -- --network $RUN -e CORE_DATABASE_URL=postgres://postgres:test@$RUN-db/postgres \
  -e PUBLIC_URL=http://localhost:3000 -e JWT_ISSUER=https://adopter.example.com -e JWT_PUBLIC_KEY="$PEM"
echo "--- no configuration"; docker run --rm $IMAGE; echo "exit $?"
echo "--- not migrated"; docker run --rm "$@" $IMAGE; echo "exit $?"
echo "--- migrate"; docker run --rm "$@" $IMAGE node node_modules/@roomtree/core/dist/migrate-cli.js; echo "exit $?"
docker run -d --name $RUN-app -p 127.0.0.1::3000 "$@" $IMAGE >/dev/null
URL=http://$(docker port $RUN-app 3000)
for _ in $(seq 20); do curl -fs $URL/health/ready && break; sleep 0.5; done
echo; curl -s $URL/v1/services; echo
echo "--- user: $(docker exec $RUN-app id -un), license: $(docker exec $RUN-app head -c 60 LICENSE | xargs)"
docker exec $RUN-db psql -U postgres -tc 'select name, version from services'
docker stop -t 10 $RUN-app >/dev/null; docker inspect -f 'exit {{.State.ExitCode}}' $RUN-app
```

Run: `docker build -t roomtree-dashboard -f apps/dashboard/Dockerfile . && bash <path to>/smoke.sh roomtree-dashboard`

Expected:
- `no configuration`: a list of four problems, `exit 1`
- `not migrated`: `The core schema is outdated. Run roomtree-core-migrate first.`, `exit 1`
- `migrate`: `The core schema is up to date`, `exit 0`
- then `{"status":"ok"}`, a problem with the code `credentials_required`, the user `node`, the start of the Apache License, a row `dashboard | 0.0.0`, and `exit 0` after stopping

- [ ] **Step 8: Run everything**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: PASS, 86 tests: 41 in `core`, 44 in `service-kit`, 1 in `dashboard`.

- [ ] **Step 9: Commit**

```bash
pnpm fix && pnpm typecheck
git add apps .dockerignore pnpm-lock.yaml
git commit -m "feat(dashboard): add the service directory container" -m "Refs #$ISSUE" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

- [ ] **Step 10: Update the handoff**

In the "Where this fits" table of this plan, set 1B to done. If `start.md` exists, do the same there, list the issues created here, and make plan 1C the next step.
