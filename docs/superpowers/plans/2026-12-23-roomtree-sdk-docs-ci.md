# Roomtree SDK, Documentation and CI Implementation Plan (1C)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a developer from outside the team run Roomtree, integrate it and contribute to it, using only what is in the repository.

**Architecture:** The routes stay the single source of the API. A test keeps `docs/api/dashboard.yaml` equal to what the dashboard serves, and the SDK types are generated from that file. A Compose file runs PostgreSQL, the migration, the dashboard and a small sample backend. CI runs the commands from the guide itself, so the guide cannot go stale.

**Tech Stack:** `openapi-typescript`, `openapi-fetch`, Vitest file snapshots, Docker Compose, GitHub Actions, Gitleaks.

**Spec:** [Foundation design](../specs/2026-12-23-roomtree-foundation-design.md), sections 1 (definition of done), 3, 13, 14 (end to end), 15 and 16.

## Where this fits

| Plan | Delivers | State |
|---|---|---|
| [1A](2026-12-23-roomtree-core.md) | `@roomtree/core` | done |
| [1B](2026-12-23-roomtree-service-kit.md) | `@roomtree/service-kit` and the `dashboard` container | done |
| **1C (this one)** | SDK, integration guide, Docker Compose, CI, open source files | done |

This completes stage 1, except for the first release. Before that release, the work listed under "Before the first release" in plan 1B has to be done. Publishing the packages to npm is also decided then.

## Global Constraints

- All repository content is in English, and written for developers outside the team.
- License: Apache 2.0. Dependencies must have licenses compatible with it. Packages and images include the license text.
- Node.js 24 or later; pnpm 10.33.2; exact dependency versions. GitHub Actions are pinned to a commit.
- Biome formats and lints, YAML and Markdown included; do not add ESLint or Prettier.
- Before writing functionality of your own, check whether a popular package already provides it. Add a package only when it greatly simplifies the work, never just in case.
- No secrets in the repository. Keys in examples are generated at runtime. CI for pull requests uses no secrets.
- No telemetry.
- Every commit references an issue on the [project board](https://github.com/users/dwozniak8/projects/9).

## Decisions made in this plan

- **`openapi-typescript` and `openapi-fetch` for the SDK.** Together they give typed calls for a few kilobytes and leave us about 40 lines of our own: the credentials.
- **TypeScript 5.9 in the SDK package only.** The generator needs the JavaScript API of the compiler, which TypeScript 7 no longer has. Everything else stays on 7.
- **The OpenAPI document is a Vitest file snapshot.** This needs no script of ours, and a forgotten update fails the ordinary tests.
- **One SDK for now, generated from the dashboard's document.** It has all common routes. Chat adds its own document when it exists.
- **Responses may gain fields.** The document no longer says `additionalProperties: false` for responses, so generated clients accept new fields. Requests still refuse unknown ones.
- **CI runs the guide** by extracting its `sh` blocks. Blocks marked `console` are not run.
- **The sample backend gives a token to anyone who asks.** It shows signing and JWKS, not a login. Compose publishes its ports only on `127.0.0.1`.
- **`pnpm licenses` checks licenses**, with a short list of accepted ones. It covers what we ship, not development tools.
- **Images are published when a maintainer pushes a version tag.** This plan adds the workflow and does not push a tag.
- **Security and conduct reports go through GitHub's private form**, so no private email address is published.

## Before you start

Branch from `main`: `git switch main && git pull && git switch -c feat/sdk-docs-ci`.

Before each task, create its issue with the task's title and goal, add it to the board, and keep the number for the commit. Task 6 uses the existing issue #16.

```bash
URL=$(gh issue create -R dwozniak8/roomtree --title "<task title>" --body "<task goal>")
gh project item-add 9 --owner dwozniak8 --url "$URL"
ISSUE=${URL##*/}
```

Shell variables may not survive between commands, so set `ISSUE` again in the command that commits. End every commit message with the co-author line of the model that wrote the commit.

### Task 1: An OpenAPI document worth committing

**Goal:** Commit an OpenAPI document that describes the API exactly, and make the tests fail when it is out of date.

**Files:**

- Modify: `packages/service-kit/src/openapi.ts`, `packages/service-kit/test/routes.test.ts`, `apps/dashboard/test/directory.test.ts`
- Generate: `docs/api/dashboard.yaml`

**Interfaces:**

- Consumes: `createApp` and `app.swagger()` from `@roomtree/service-kit`.
- Produces: `docs/api/dashboard.yaml`, the input of the SDK (Task 2). Its named schemas are `Problem`, `Room`, `Member`, `User` and `Service`.

- [ ] **Step 1: Write the failing tests**

Apply this change:

```diff
diff --git a/apps/dashboard/test/directory.test.ts b/apps/dashboard/test/directory.test.ts
index 7c736dc..55e3cc3 100644
--- a/apps/dashboard/test/directory.test.ts
+++ b/apps/dashboard/test/directory.test.ts
@@ -1,10 +1,13 @@
 import { createHash } from 'node:crypto';
+import { readFileSync } from 'node:fs';
 import { createDatabase, type Database, heartbeat, migrate } from '@roomtree/core';
 import { createApp, loadConfig } from '@roomtree/service-kit';
 import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
 import { afterAll, beforeAll, expect, test } from 'vitest';
 import { directoryRoutes } from '../src/routes.js';
 
+const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
+const { version } = JSON.parse(manifest) as { version: string };
 const KEY = 'test-server-key';
 const issuer = await createIssuer();
 let db: Database;
@@ -22,7 +25,7 @@ beforeAll(async () => {
     LOG_LEVEL: 'error',
   });
   const routes = directoryRoutes(db);
-  app = await createApp({ name: 'dashboard', version: '1.0.0', config, db, routes });
+  app = await createApp({ name: 'dashboard', version, config, db, routes });
 });
 afterAll(async () => {
   await app.close();
@@ -58,3 +61,9 @@ test('the server key lists services, and a request without credentials is refuse
   expect(anonymous.statusCode).toBe(401);
   expect(anonymous.json()).toMatchObject({ code: 'credentials_required' });
 });
+
+test('the committed OpenAPI document is up to date', async () => {
+  // After a deliberate change of the API, run `pnpm generate`.
+  const document = app.swagger({ yaml: true });
+  await expect(document).toMatchFileSnapshot('../../../docs/api/dashboard.yaml');
+});
diff --git a/packages/service-kit/test/routes.test.ts b/packages/service-kit/test/routes.test.ts
index c09a507..34ef0e5 100644
--- a/packages/service-kit/test/routes.test.ts
+++ b/packages/service-kit/test/routes.test.ts
@@ -238,14 +238,23 @@ test('OpenAPI describes every route, its credentials and errors', () => {
       string,
       Record<string, { operationId: string; security: unknown; responses: object }>
     >;
-    components: { schemas: object };
+    components: { schemas: Record<string, object> };
   };
   expect(Object.keys(document.paths)).not.toContain('/health/live');
   expect(document.paths['/v1/spaces']?.post?.security).toEqual([{ serverKey: [] }]);
   expect(document.paths['/v1/me']?.get?.security).toEqual([{ userToken: [] }]);
   expect(document.paths['/v1/rooms/{id}']?.delete?.responses).toHaveProperty('default');
-  expect(Object.keys(document.components.schemas)).toEqual(
-    expect.arrayContaining(['Room', 'Member', 'User', 'Problem']),
-  );
+  // No unused `…Input` copies.
+  expect(Object.keys(document.components.schemas).sort()).toEqual([
+    'Member',
+    'Problem',
+    'Room',
+    'User',
+  ]);
   expect(JSON.stringify(document)).toContain('#/components/schemas/Room');
+  // Requests refuse unknown fields; clients must accept new ones in responses.
+  expect(document.components.schemas.Room).not.toHaveProperty('additionalProperties');
+  expect(document.paths['/v1/rooms/{id}']?.patch).toMatchObject({
+    requestBody: { content: { 'application/json': { schema: { additionalProperties: false } } } },
+  });
 });
```

- [ ] **Step 2: Run the service kit test to make sure it fails**

Run: `pnpm install && pnpm build && pnpm --filter @roomtree/service-kit exec vitest run test/routes.test.ts`
Expected: FAIL in "OpenAPI describes every route", because of the additional `MemberInput`, `ProblemInput`, `RoomInput` and `UserInput`.

- [ ] **Step 3: Implement it**

Apply this change:

```diff
diff --git a/packages/service-kit/src/openapi.ts b/packages/service-kit/src/openapi.ts
index 7b62cc0..31abf14 100644
--- a/packages/service-kit/src/openapi.ts
+++ b/packages/service-kit/src/openapi.ts
@@ -1,6 +1,10 @@
 import swagger from '@fastify/swagger';
 import type { FastifyInstance } from 'fastify';
-import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
+import {
+  createJsonSchemaTransform,
+  createJsonSchemaTransformObject,
+} from 'fastify-type-provider-zod';
+import type { OpenAPIV3_1 } from 'openapi-types';
 import type { Access } from './auth.js';
 import { problemSchema } from './errors.js';
 
@@ -16,6 +20,23 @@ const problem = {
   content: { 'application/problem+json': { schema: problemSchema } },
 };
 
+const options: Parameters<typeof createJsonSchemaTransform>[0] = {
+  zodToJsonConfig: {
+    override: ({ zodSchema, jsonSchema }) => {
+      const { def } = zodSchema._zod;
+      if (def.type === 'undefined') jsonSchema.type = 'null';
+      // Only strict objects refuse unknown fields. Responses may gain fields in a minor version.
+      if (def.type === 'object' && !('catchall' in def && def.catchall)) {
+        delete jsonSchema.additionalProperties;
+      }
+      // The format says the same as these very long patterns.
+      if (jsonSchema.format) delete jsonSchema.pattern;
+    },
+  },
+};
+const transform = createJsonSchemaTransform(options);
+const transformObject = createJsonSchemaTransformObject(options);
+
 /** Makes `app.swagger()` return the OpenAPI document of every route added afterwards. */
 export async function addOpenApi(
   app: FastifyInstance,
@@ -36,8 +57,19 @@ export async function addOpenApi(
       const { schema, route } = document;
       const response = { ...(schema?.response as object), default: problem };
       const security = SECURITY[route.config?.access ?? 'public'];
-      return jsonSchemaTransform({ ...document, schema: { ...schema, response, security } });
+      return transform({ ...document, schema: { ...schema, response, security } });
+    },
+    transformObject: (document) => {
+      const result = transformObject(document) as OpenAPIV3_1.Document;
+      // The library adds an `…Input` copy of every named schema, also when no request uses it.
+      const text = JSON.stringify(result);
+      const schemas = Object.entries(result.components?.schemas ?? {}).filter(
+        ([id]) => !id.endsWith('Input') || text.includes(`"#/components/schemas/${id}"`),
+      );
+      return {
+        ...result,
+        components: { ...result.components, schemas: Object.fromEntries(schemas) },
+      };
     },
-    transformObject: jsonSchemaTransformObject,
   });
 }
```

- [ ] **Step 4: Create the document**

Run: `pnpm --filter @roomtree/service-kit build && pnpm --filter @roomtree/dashboard exec vitest run`
Expected: PASS, 3 tests, `Snapshots 1 written`. Read `docs/api/dashboard.yaml`: it has 17 operations and no `Input` schemas.

- [ ] **Step 5: Run the tests again**

Run: `pnpm --filter @roomtree/service-kit exec vitest run test/routes.test.ts && pnpm --filter @roomtree/dashboard exec vitest run`
Expected: PASS, and nothing is written this time.

- [ ] **Step 6: Commit**

```bash
pnpm fix && pnpm typecheck
git add packages/service-kit apps/dashboard docs/api
git commit -m "feat(service-kit): commit an exact OpenAPI document" -m "Refs #$ISSUE"
```

### Task 2: The SDK

**Goal:** Give adopters a typed client whose types always match the API.

**Files:**

- Create: `packages/sdk/package.json`, `packages/sdk/tsconfig.json`, `packages/sdk/tsconfig.build.json`, `packages/sdk/vitest.config.ts`, `packages/sdk/src/index.ts`, `packages/sdk/README.md`
- Generate: `packages/sdk/src/schema.ts`
- Modify: `package.json`
- Test: `packages/sdk/test/client.test.ts`

**Interfaces:**

- Consumes: `docs/api/dashboard.yaml` (Task 1).
- Produces: `createRoomtree(options: RoomtreeOptions): Roomtree`, the types `Member`, `Problem`, `Room`, `Service`, `User` and `paths`, and the root script `pnpm generate`, which CI runs (Task 6).

- [ ] **Step 1: Create the package**

Create `packages/sdk/package.json`:

```json
{
  "name": "@roomtree/sdk",
  "version": "0.0.0",
  "description": "Typed client for the HTTP API of Roomtree services",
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
    "generate": "openapi-typescript ../../docs/api/dashboard.yaml -o src/schema.ts --root-types --root-types-no-schema-prefix && biome check --write src/schema.ts",
    "test": "vitest run",
    "typecheck": "tsc -p tsconfig.json"
  },
  "dependencies": {
    "openapi-fetch": "0.17.0"
  },
  "devDependencies": {
    "@roomtree/core": "workspace:*",
    "@roomtree/service-kit": "workspace:*",
    "@roomtree/testing": "workspace:*",
    "openapi-typescript": "7.13.0",
    "typescript": "5.9.3"
  }
}
```

Create `packages/sdk/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "noEmit": true },
  "include": ["src", "test", "vitest.config.ts"]
}
```

Create `packages/sdk/tsconfig.build.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

Create `packages/sdk/vitest.config.ts`:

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

Apply this change:

```diff
diff --git a/package.json b/package.json
index b12db91..c67f37d 100644
--- a/package.json
+++ b/package.json
@@ -11,6 +11,7 @@
     "build": "pnpm -r build",
     "check": "biome check .",
     "fix": "biome check --write .",
+    "generate": "pnpm build && pnpm --filter @roomtree/dashboard exec vitest run -u && pnpm --filter @roomtree/sdk generate",
     "prepare": "husky",
     "test": "pnpm build && pnpm -r test",
     "typecheck": "pnpm build && pnpm -r typecheck"
```

Run: `pnpm install`

- [ ] **Step 2: Write the failing test**

Create `packages/sdk/test/client.test.ts`:

```ts
import { createHash } from 'node:crypto';
import { createDatabase, type Database, migrate } from '@roomtree/core';
import { createApp, loadConfig } from '@roomtree/service-kit';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createRoomtree } from '../src/index.js';

const SERVER_KEY = 'test-server-key';
const issuer = await createIssuer();
let db: Database;
let app: Awaited<ReturnType<typeof createApp>>;
let baseUrl: string;
beforeAll(async () => {
  const url = await emptyDatabase();
  db = createDatabase(url);
  await migrate(db);
  const config = loadConfig({
    CORE_DATABASE_URL: url,
    PUBLIC_URL: 'http://localhost',
    JWT_ISSUER: ISSUER,
    JWT_PUBLIC_KEY: issuer.publicKeyPem,
    SERVER_KEY_HASHES: createHash('sha256').update(SERVER_KEY).digest('hex'),
    LOG_LEVEL: 'error',
  });
  app = await createApp({ name: 'test', version: '1.0.0', config, db });
  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await app.close();
  await db.$client.end();
});

test('a user lists rooms and creates a child room', async () => {
  const token = vi.fn(() => issuer.sign({ role: 'member', roomName: 'Acme' }));
  const roomtree = createRoomtree({ baseUrl, token });
  const { data: rooms } = await roomtree.GET('/v1/rooms');
  const space = rooms?.items[0];
  expect(space).toMatchObject({ name: 'Acme', type: 'space' });
  const { data: room } = await roomtree.POST('/v1/rooms/{id}/children', {
    params: { path: { id: space?.id ?? '' } },
    body: { name: 'General' },
  });
  expect(room).toMatchObject({ name: 'General', parentId: space?.id, role: 'admin' });
  // A fresh token for every request, so that an expired one can be replaced.
  expect(token).toHaveBeenCalledTimes(2);
});

test('an error has a stable code', async () => {
  const roomtree = createRoomtree({ baseUrl, token: () => issuer.sign({ role: 'member' }) });
  const { data, error, response } = await roomtree.GET('/v1/rooms/{id}', {
    params: { path: { id: 'missing' } },
  });
  expect(data).toBeUndefined();
  expect(error?.code).toBe('room_not_found');
  expect(response.status).toBe(404);
});

test('a backend uses the server key, and user IDs are encoded', async () => {
  const roomtree = createRoomtree({ baseUrl, serverKey: SERVER_KEY });
  const path = { userId: 'auth0|1/2' };
  await roomtree.PUT('/v1/users/{userId}', { params: { path }, body: { name: 'Bob' } });
  const { data } = await roomtree.GET('/v1/users/{userId}', { params: { path } });
  expect(data).toMatchObject({ id: 'auth0|1/2', name: 'Bob' });
  const removed = await roomtree.DELETE('/v1/users/{userId}', { params: { path } });
  expect(removed.error).toBeUndefined();
  expect(removed.response.status).toBe(204);
});
```

- [ ] **Step 3: Run it to make sure it fails**

Run: `pnpm --filter "@roomtree/sdk^..." build && pnpm --filter @roomtree/sdk exec vitest run`
Expected: FAIL, `src/index.js` cannot be found.

- [ ] **Step 4: Implement it**

Create `packages/sdk/src/index.ts`:

```ts
import createClient, { type Client } from 'openapi-fetch';
import type { paths } from './schema.js';

export type { Member, Problem, paths, Room, Service, User } from './schema.js';

export interface RoomtreeOptions {
  /** Address of a Roomtree service, such as `https://chat.example.com`. */
  baseUrl: string;
  /**
   * Returns a user token from your backend. It is called before every request, so cache the token
   * and renew it shortly before it expires.
   */
  token?: (() => string | Promise<string>) | undefined;
  /** Full access to every space. Only for your backend; never send it to a browser. */
  serverKey?: string | undefined;
  /** Replaces the global `fetch`. */
  fetch?: ((request: Request) => Promise<Response>) | undefined;
}

export type Roomtree = Client<paths>;

/**
 * Creates a client for one service. A call returns `{ data }` or `{ error }`, where `error` is a
 * problem with a stable `code`. It throws only when there is no response.
 */
export function createRoomtree(options: RoomtreeOptions): Roomtree {
  const { baseUrl, token, serverKey, fetch } = options;
  const client = createClient<paths>({ baseUrl, ...(fetch && { fetch }) });
  client.use({
    async onRequest({ request }) {
      if (token) request.headers.set('authorization', `Bearer ${await token()}`);
      if (serverKey) request.headers.set('x-roomtree-key', serverKey);
      return request;
    },
  });
  return client;
}
```

Create `packages/sdk/README.md`:

````markdown
# @roomtree/sdk

A typed client for the HTTP API of Roomtree services. It works in browsers and in Node.js. The
types come from the [OpenAPI document](../../docs/api/dashboard.yaml).

## In your frontend

```ts
import { createRoomtree } from '@roomtree/sdk';

const roomtree = createRoomtree({
  baseUrl: 'https://chat.example.com',
  // Your own function, which gets a token from your backend.
  token: () => getRoomtreeToken(),
});

const { data, error } = await roomtree.GET('/v1/rooms');
if (error) console.error(error.code);
else console.log(data.items);
```

`token` is called before every request. Cache the token and renew it shortly before it expires.

A call throws only when there is no response, for example without a network connection. Otherwise
it returns `data` or `error`. The [error reference](../../docs/errors.md) explains every
`error.code`.

## In your backend

```ts
const roomtree = createRoomtree({
  baseUrl: 'https://chat.example.com',
  serverKey: process.env.ROOMTREE_SERVER_KEY,
});

await roomtree.DELETE('/v1/users/{userId}', { params: { path: { userId: 'ada' } } });
```

The server key gives full access to every space. Never send it to a browser.

## Changing the API

`src/schema.ts` is generated. After changing a route, run `pnpm generate` in the repository root
and commit the result.
````

Run: `pnpm --filter @roomtree/sdk generate`
Expected: `packages/sdk/src/schema.ts` is created.

- [ ] **Step 5: Run the test and generate everything once more**

Run: `pnpm --filter @roomtree/sdk typecheck && pnpm --filter @roomtree/sdk exec vitest run`
Expected: PASS, 3 tests.

Run: `git add -A && pnpm generate && git diff --exit-code`
Expected: exit 0, because generating twice changes nothing.

- [ ] **Step 6: Commit**

```bash
pnpm fix && pnpm typecheck
git add package.json pnpm-lock.yaml packages/sdk
git commit -m "feat(sdk): add a typed client" -m "Refs #$ISSUE"
```

### Task 3: A migration command in the image

**Goal:** Let the image run `roomtree-core-migrate` by name, and rebuild it without downloading the dependencies again.

**Files:**

- Modify: `apps/dashboard/Dockerfile`, `apps/dashboard/README.md`

**Interfaces:**

- Produces: the command `roomtree-core-migrate` in the image (used by Task 4), and a build that serves several platforms (used by Task 6).

- [ ] **Step 1: See it fail**

Run: `docker build -t roomtree-dashboard -f apps/dashboard/Dockerfile . && docker run --rm roomtree-dashboard roomtree-core-migrate`
Expected: FAIL, the command cannot be found.

- [ ] **Step 2: Implement it**

Apply this change:

````diff
diff --git a/apps/dashboard/Dockerfile b/apps/dashboard/Dockerfile
index 8de5a9d..c4a7941 100644
--- a/apps/dashboard/Dockerfile
+++ b/apps/dashboard/Dockerfile
@@ -1,10 +1,14 @@
 # Build from the repository root: docker build -f apps/dashboard/Dockerfile .
-FROM node:24-alpine AS build
+# The code is JavaScript, so one build serves every platform.
+FROM --platform=$BUILDPLATFORM node:24-alpine AS build
 RUN npm install --global pnpm@10.33.2
 WORKDIR /repo
+# Dependencies are downloaded again only when the lockfile changes.
+COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
+RUN pnpm fetch
 COPY . .
 # Scripts are skipped because the Git hooks are not needed here.
-RUN pnpm install --frozen-lockfile --ignore-scripts
+RUN pnpm install --frozen-lockfile --offline --ignore-scripts
 RUN pnpm --filter "@roomtree/dashboard..." build
 RUN pnpm --filter @roomtree/dashboard deploy --prod --legacy --ignore-scripts /out
 
@@ -13,6 +17,7 @@ ENV NODE_ENV=production
 WORKDIR /app
 COPY --from=build /out ./
 COPY LICENSE ./
+RUN ln -s /app/node_modules/@roomtree/core/dist/migrate-cli.js /usr/local/bin/roomtree-core-migrate
 USER node
 EXPOSE 3000
 HEALTHCHECK CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health/live" || exit 1
diff --git a/apps/dashboard/README.md b/apps/dashboard/README.md
index 0bddecf..e82ae57 100644
--- a/apps/dashboard/README.md
+++ b/apps/dashboard/README.md
@@ -21,8 +21,7 @@ docker build -t roomtree-dashboard -f apps/dashboard/Dockerfile .
 The image also contains the migration command. Run it once per deployment, before any service:
 
 ```sh
-docker run --rm -e CORE_DATABASE_URL roomtree-dashboard \
-  node node_modules/@roomtree/core/dist/migrate-cli.js
+docker run --rm -e CORE_DATABASE_URL roomtree-dashboard roomtree-core-migrate
 ```
 
 Then start the dashboard. Replace the example values with your own:
````

- [ ] **Step 3: Check it**

Run: `docker build -t roomtree-dashboard -f apps/dashboard/Dockerfile . && docker run --rm roomtree-dashboard roomtree-core-migrate`
Expected: `CORE_DATABASE_URL is required`, exit 1.

Run: `docker buildx build --platform linux/amd64,linux/arm64 -f apps/dashboard/Dockerfile .`
Expected: both platforms build. If the local Docker cannot build several platforms, report it; do not change the Docker configuration.

- [ ] **Step 4: Commit**

```bash
pnpm fix && pnpm typecheck
git add apps/dashboard
git commit -m "feat(dashboard): add the migration command to the image" -m "Refs #$ISSUE"
```

### Task 4: The Compose example and Getting started

**Goal:** Reach the definition of done: start Docker Compose, get a token, list the rooms and create a child room, without a server key.

**Files:**

- Create: `examples/compose.yaml`, `examples/backend/package.json`, `examples/backend/server.js`, `examples/backend/Dockerfile`, `docs/getting-started.md`, `scripts/run-docs.sh`

**Interfaces:**

- Consumes: the image and `roomtree-core-migrate` (Task 3).
- Produces: `scripts/run-docs.sh <page>`, which runs the `sh` blocks of a page (used by Task 6), and the example files that the guide links to (Task 5).

- [ ] **Step 1: Write the guide, which is also the test**

Create `docs/getting-started.md`:

````markdown
# Getting started

Run Roomtree on your computer, get a user token, list the rooms and create one. You need Docker,
`curl` and `jq`.

CI runs the `sh` blocks on this page, in order.

## 1. Start the example

```console
git clone https://github.com/dwozniak8/roomtree.git
cd roomtree
```

```sh
docker compose -f examples/compose.yaml up --build --wait
```

This starts PostgreSQL, prepares its schema and runs two servers:

- `http://localhost:3000` is the Roomtree `dashboard`. It has the routes that every Roomtree
  service has, and a directory of the services.
- `http://localhost:4000` is [a small backend](../examples/backend/server.js) that stands in for
  yours. It signs user tokens.

## 2. Get a token

Your backend decides who the user is, which room they start in and what role they have there.
Here, Ada is a member of the room `acme`:

```sh
TOKEN=$(curl -fsS "http://localhost:4000/token?user=ada&room=acme&role=member")
```

## 3. List the rooms

```sh
curl -fsS http://localhost:3000/v1/rooms -H "Authorization: Bearer $TOKEN" | jq
```

The list has one room, `acme`, of the type `space`. Nobody created it by hand: a token with a
`role` creates its space when it is first used.

## 4. Create a child room

```sh
SPACE=$(curl -fsS http://localhost:3000/v1/rooms -H "Authorization: Bearer $TOKEN" | jq -er '.items[0].id')

curl -fsS "http://localhost:3000/v1/rooms/$SPACE/children" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "General"}' | jq
```

Ada created the room, so her `role` in it is `admin`. It is now listed below the space:

```sh
curl -fsS "http://localhost:3000/v1/rooms/$SPACE/children" -H "Authorization: Bearer $TOKEN" |
  jq -e '.items[] | select(.name == "General")'
```

## 5. Clean up

```sh
docker compose -f examples/compose.yaml down --volumes
```

Next, connect [your own backend](integration.md).
````

Create `scripts/run-docs.sh`:

````bash
#!/usr/bin/env bash
# Runs the `sh` code blocks of a Markdown page in one shell, in order, and stops at the first error.
set -euo pipefail
awk '/^```sh$/ { inside = 1; next } /^```/ { inside = 0 } inside' "$1" | bash -euxo pipefail
````

Run: `chmod +x scripts/run-docs.sh && ./scripts/run-docs.sh docs/getting-started.md`
Expected: FAIL, `examples/compose.yaml` does not exist.

- [ ] **Step 2: Create the sample backend**

Create `examples/backend/package.json`:

```json
{
  "name": "roomtree-example-backend",
  "private": true,
  "license": "Apache-2.0",
  "type": "module",
  "dependencies": {
    "jose": "6.3.1"
  }
}
```

Create `examples/backend/server.js`:

```js
import { createServer } from 'node:http';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';

const issuer = process.env.ISSUER ?? 'http://localhost:4000';

// Generated at every start, which signs everyone out. Keep your real key in a secret store.
const { publicKey, privateKey } = await generateKeyPair('ES256');
const jwk = await exportJWK(publicKey);
// The key ID lets Roomtree find a new key when you replace this one.
const kid = await calculateJwkThumbprint(jwk);
const keys = { keys: [{ ...jwk, kid, alg: 'ES256', use: 'sig' }] };

function issueToken({ user, room, role }) {
  return new SignJWT({ name: user, roomId: room, ...(role && { role }) })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setIssuer(issuer)
    .setAudience('roomtree')
    .setSubject(user)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey);
}

const server = createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, issuer);
  if (pathname === '/.well-known/jwks.json') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(keys));
    return;
  }
  // Only for this example: anyone can get a token for any user, room and role. Your backend
  // takes the user from its own session and decides the room and role itself.
  const { user, room, role } = Object.fromEntries(searchParams);
  if (pathname === '/token' && user && room) {
    response.end(await issueToken({ user, room, role }));
    return;
  }
  response.statusCode = pathname === '/token' ? 400 : 404;
  response.end('Use /token?user=ada&room=acme&role=member\n');
});
server.listen(4000);

process.on('SIGTERM', () => process.exit(0));
```

Create `examples/backend/Dockerfile`:

```text
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts
COPY server.js ./
USER node
CMD ["node", "server.js"]
```

- [ ] **Step 3: Create the Compose file**

Create `examples/compose.yaml`:

```yaml
# A complete Roomtree installation for trying it out on your own computer:
#   docker compose -f examples/compose.yaml up --build --wait
name: roomtree-example

services:
  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_DB: roomtree
      # Only containers of this example can connect. Use a password in your own installation.
      POSTGRES_HOST_AUTH_METHOD: trust
    healthcheck:
      test: pg_isready -h 127.0.0.1 -U postgres
      interval: 1s
      retries: 60

  # Runs once per deployment and must succeed before any service starts.
  migrate:
    image: roomtree-dashboard
    build: &dashboard
      context: ..
      dockerfile: apps/dashboard/Dockerfile
    command: roomtree-core-migrate
    environment:
      CORE_DATABASE_URL: &database postgres://postgres@postgres/roomtree
    depends_on:
      postgres:
        condition: service_healthy

  dashboard:
    image: roomtree-dashboard
    build: *dashboard
    environment:
      CORE_DATABASE_URL: *database
      PUBLIC_URL: http://localhost:3000
      JWT_ISSUER: http://localhost:4000
      JWT_JWKS_URL: http://backend:4000/.well-known/jwks.json
      # The origin of your frontend.
      CORS_ORIGINS: http://localhost:5173
      # Optional: a hash of your server key, see docs/integration.md.
      SERVER_KEY_HASHES: ${SERVER_KEY_HASHES:-}
    ports:
      - 127.0.0.1:3000:3000
    healthcheck:
      interval: 1s
      retries: 60
    depends_on:
      migrate:
        condition: service_completed_successfully
      backend:
        condition: service_healthy

  # Stands in for your own backend, which signs in users and issues their tokens.
  backend:
    build: backend
    environment:
      ISSUER: http://localhost:4000
    ports:
      - 127.0.0.1:4000:4000
    healthcheck:
      test: wget -qO- http://127.0.0.1:4000/.well-known/jwks.json
      interval: 1s
      retries: 60
```

- [ ] **Step 4: Run the guide**

The ports 3000 and 4000 must be free. If another program uses one, report it; do not stop that program.

Run: `./scripts/run-docs.sh docs/getting-started.md`
Expected: exit 0. The output shows the space `acme` with the role `member` and the room `General` with the role `admin`. Afterwards `docker ps -a --filter name=roomtree-example -q` prints nothing.

The page links to `integration.md`, which Task 5 creates.

- [ ] **Step 5: Commit**

```bash
pnpm fix && pnpm typecheck
git add examples docs/getting-started.md scripts
git commit -m "feat: add a Docker Compose example and a getting started guide" -m "Refs #$ISSUE"
```

### Task 5: The integration guide and error reference

**Goal:** Explain how to integrate Roomtree, from the first token to production, and what to do about every error.

**Files:**

- Create: `docs/integration.md`, `docs/errors.md`
- Test: `packages/service-kit/test/docs.test.ts`

**Interfaces:**

- Consumes: `ERRORS` from `packages/service-kit/src/errors.ts`; the example files (Task 4).
- Produces: one heading per error code, so that `docs/errors.md#<code>` is a stable link.

- [ ] **Step 1: Write the failing test**

Create `packages/service-kit/test/docs.test.ts`:

```ts
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { ERRORS } from '../src/errors.js';

test('the error reference describes every error with its status', () => {
  const page = readFileSync(new URL('../../../docs/errors.md', import.meta.url), 'utf8');
  const described = [...page.matchAll(/^## (\w+)\n\nStatus (\d+)\./gm)].map(([, code, status]) => [
    code,
    Number(status),
  ]);
  const expected = Object.entries(ERRORS).map(([code, { status }]) => [code, status]);
  expect(described).toEqual(expected.sort());
});
```

Run: `pnpm --filter @roomtree/service-kit exec vitest run test/docs.test.ts`
Expected: FAIL, `docs/errors.md` does not exist.

- [ ] **Step 2: Write the pages**

Create `docs/errors.md`:

````markdown
# Error reference

Every error has the type `application/problem+json` ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)):

```json
{
  "type": "urn:roomtree:error:room_not_found",
  "title": "The room does not exist or is not accessible",
  "status": 404,
  "code": "room_not_found",
  "requestId": "0b0c4c5e-6b5e-4b8e-9d0e-0f3f0a6f2f5e"
}
```

Use `code` in your program: it does not change between minor versions, while `title` can. The logs
of the service contain the same `requestId`. The error `validation_failed` also has `errors`, a list
of `field` and `message`.

## ambiguous_credentials

Status 400. The request has both a user token and a server key.

**What to do:** Send only one of them.

## bad_request

Status 400. The request is malformed: the body is not valid JSON, or a text contains characters that cannot be stored, such as a null character. A `DELETE` with `Content-Type: application/json` and no body also gives this error.

**What to do:** Correct the request. Leave out `Content-Type` when there is no body.

## contains_private_rooms

Status 409. The room you are deleting has private rooms below it that you cannot access.

**What to do:** Ask an admin of those rooms to delete them first, or delete the room from your backend with the server key.

## credentials_required

Status 401. The route needs credentials that the request does not have. Some routes accept only a user token, and some only a server key.

**What to do:** Check in the [OpenAPI document](api/dashboard.yaml) what the route accepts, and send it.

## external_id_conflict

Status 409. Another room already has this `externalId`.

**What to do:** Use the existing room, or choose another ID. The server key can find a space with `GET /v1/spaces?externalId=…`.

## external_id_not_allowed

Status 403. A user tried to set `externalId`.

**What to do:** Create the room from your backend with the server key, or leave the field out.

## insufficient_role

Status 403. The user can see the room, but their role does not allow this action.

**What to do:** Give them a higher role, or hide the action from them. [Rooms and permissions](integration.md#rooms-and-permissions) lists what each role can do.

## internal_error

Status 500. Something failed that we did not expect.

**What to do:** Find the `requestId` in the logs of the service. If it looks like a bug, open an issue without any private data.

## invalid_server_key

Status 401. The hash of the server key is not in `SERVER_KEY_HASHES`, or no hashes are set.

**What to do:** Set the variable to the SHA-256 hash of the key, not to the key itself, and restart the service.

## invalid_token

Status 401. The user token cannot be verified: a wrong signature, `iss` or `aud`, a missing claim, or an algorithm we do not accept.

**What to do:** Read the `reason` in the log entry with the same `requestId`, and compare the token with [the claims](integration.md#1-sign-user-tokens).

## membership_not_found

Status 404. The person has no role of their own in this room. They may have an inherited one.

**What to do:** Remove their role in the room above where it was given, or make this room private.

## metadata_too_large

Status 422. `metadata` is larger than 16 KB, or nested too deeply.

**What to do:** Keep large data in your own system and store only its ID here.

## payload_too_large

Status 413. The request body is larger than the service accepts.

**What to do:** Send less data in one request.

## room_not_found

Status 404. The room does not exist, or the user cannot access it. Roomtree does not say which.

**What to do:** Check the ID, whether the token's `roomId` is in the same space, and whether the user has a role there.

## route_not_found

Status 404. There is no such route, or it does not have this method.

**What to do:** Check the path and the method in the [OpenAPI document](api/dashboard.yaml).

## service_not_found

Status 404. The directory has no service with this name.

**What to do:** List the services with `GET /v1/services`.

## service_unavailable

Status 503. The service cannot reach its database, or cannot fetch your public keys.

**What to do:** Try again after a moment. If it continues, check the database, `JWT_JWKS_URL` and the logs.

## space_cannot_be_private

Status 422. The request makes a space private.

**What to do:** Create a private room in the space instead.

## token_expired

Status 401. The `exp` time of the user token has passed.

**What to do:** Get a new token from your backend and repeat the request.

## token_room_not_found

Status 403. The room in `roomId` does not exist or was deleted, and the token cannot create it.

**What to do:** Check `roomId`. To create a space, issue a new token with a `role`. An ID assigned by Roomtree cannot be used again after its room is deleted.

## unsupported_media_type

Status 415. The body has a content type other than JSON.

**What to do:** Send JSON with `Content-Type: application/json`.

## user_deleted

Status 403. The user was deleted, but their token is still valid.

**What to do:** To bring them back, create them again with `PUT /v1/users/{userId}`.

## user_disabled

Status 403. The user is blocked in the whole installation.

**What to do:** To unblock them, send `PUT /v1/users/{userId}` with `"disabled": false`.

## user_not_found

Status 404. There is no user with this ID, or they were deleted.

**What to do:** Check that it is the `sub` value from your tokens, URL-encoded. Create the user with `PUT /v1/users/{userId}`.

## user_not_in_space

Status 422. An admin tried to add someone who has no access to any room in the space. The answer is the same when the person does not exist.

**What to do:** Issue the person a token with a `role`, or add them from your backend with the server key.

## validation_failed

Status 400. A field or a query parameter is missing, unknown or has a wrong value.

**What to do:** Correct the fields listed in `errors`.
````

Create `docs/integration.md`:

````markdown
# Integration guide

Roomtree has no login and no user interface. Your backend signs a token for each user, and your
frontend sends it to the Roomtree services. That is all a basic integration needs.

If you have not run Roomtree yet, begin with [Getting started](getting-started.md).

## 1. Sign user tokens

A user token is a JWT signed with your private key. Roomtree only needs the public key.

```js
import { SignJWT } from 'jose';

const token = await new SignJWT({ name: 'Ada', roomId: 'acme', role: 'member' })
  .setProtectedHeader({ alg: 'ES256', kid: 'key-1' })
  .setIssuer('https://app.example.com')
  .setAudience('roomtree')
  .setSubject('user-1')
  .setIssuedAt()
  .setExpirationTime('15m')
  .sign(privateKey);
```

| Claim                | Required | Meaning                                                          |
| -------------------- | -------- | ---------------------------------------------------------------- |
| `iss`                | yes      | the same value as `JWT_ISSUER`                                   |
| `aud`                | yes      | `roomtree`                                                       |
| `sub`                | yes      | the user's ID in your system                                     |
| `name`               | yes      | display name                                                     |
| `roomId`             | yes      | the starting room: your own ID, or an ID assigned by Roomtree    |
| `iat`, `exp`         | yes      | when the token was issued and when it expires                    |
| `role`               | no       | `viewer`, `member` or `admin` in the `roomId` room               |
| `roomName`           | no       | name of the space, if this token creates it; `roomId` by default |
| `email`, `avatarUrl` | no       | profile                                                          |

- Sign with RS256, ES256 or EdDSA. Roomtree refuses HS256.
- Keep tokens short-lived. We recommend 15 minutes.
- Your server clocks may differ from ours by up to 30 seconds.

### Publish your public key

Serve your public keys as a JWKS and set `JWT_JWKS_URL` to its address. Give every key a `kid`, and
put the same `kid` in the header of the tokens it signs. Roomtree fetches the keys again when it
sees a new `kid`, so you can replace a key without restarting anything:

1. Add the new key to the JWKS, next to the old one.
2. Sign new tokens with the new key.
3. Remove the old key after the last token it signed has expired.

If you have a single key that rarely changes, set `JWT_PUBLIC_KEY` to its PEM text instead.

[The example backend](../examples/backend/server.js) does all of this in one file.

## 2. Understand what a token grants

`roomId` limits the token to one space. Rooms in other spaces look as if they did not exist, even
if the user belongs to them.

`role` is what gives access:

- **With `role`**, the token adds the user to the `roomId` room, or changes their role there. If no
  such room exists, it creates a space.
- **Without `role`**, the token changes nothing. The user has the access they already had, and an
  unknown room gives [`token_room_not_found`](errors.md#token_room_not_found).

The latest change wins. A token with `role` replaces a role set in your application if the token
was issued later. If you want people to manage roles in the application, send `role` only when you
add someone.

## 3. Call the API from your frontend

Allow your frontend's origin with `CORS_ORIGINS`, then use the [SDK](../packages/sdk/README.md) or
any HTTP client. The [OpenAPI document](api/dashboard.yaml) describes every route.

- Lists return `items` and `nextCursor`. Pass `nextCursor` as `cursor` to get the next page.
- Accept fields you do not know. Responses can gain new ones in a minor version.
- Send `Content-Type: application/json` only with a body. A `DELETE` with this header and no body
  gives [`bad_request`](errors.md#bad_request).
- Handle errors by their `code`. The [error reference](errors.md) lists all of them.

## Rooms and permissions

Rooms form a tree. The top room is a `space`; below it, `room` and `thread` can be nested freely
and differ only in what they mean to you.

| Role     | Can                                                   |
| -------- | ----------------------------------------------------- |
| `viewer` | read                                                  |
| `member` | also create content and child rooms                   |
| `admin`  | also manage members and settings, and delete the room |

- A role applies to the room and to everything below it. The highest role counts.
- A private room stops this. Only its own members see it, not even the admins above it.
- Whoever creates a room becomes its admin.
- An admin can add only people who already have access to some room in the space. Others need a
  token with `role`, or the server key.
- Deleting a room permanently deletes everything below it.

Store your own data, such as a color or an icon, in `metadata`: a JSON object of up to 16 KB that
Roomtree does not read.

## Server key (optional)

You need it only when no user is present: to remove access at once, to delete a user or a space, or
to add people before their first visit. Create a key and its hash:

```sh
KEY=$(openssl rand -hex 32)
HASH=$(printf %s "$KEY" | openssl dgst -sha256 -r | cut -d ' ' -f 1)
```

Set `SERVER_KEY_HASHES` to the hash. Keep the key in your backend and send it in the
`X-Roomtree-Key` header:

```console
curl https://chat.example.com/v1/spaces -H "X-Roomtree-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"name": "Acme", "externalId": "acme"}'
```

The key gives full access to every space, so never send it to a browser. To replace it, set both
hashes, separated by a comma, switch your backend to the new key, and remove the old hash.

### Remove someone's access

| You want to                     | Do this                                                           | Takes effect          |
| ------------------------------- | ----------------------------------------------------------------- | --------------------- |
| end access without a server key | stop issuing tokens for the user                                  | when the last expires |
| remove a person from a room     | `DELETE /v1/rooms/{id}/members/{userId}`                          | next request          |
| block a person everywhere       | `PUT /v1/users/{userId}` with their `name` and `"disabled": true` | next request          |
| erase a person's profile        | `DELETE /v1/users/{userId}`                                       | next request          |

After you remove a person from a room, stop sending `role` for that room in their new tokens. A
later token with `role` adds them again. A blocked or erased person stays out whatever their token
says, until your backend restores them with `PUT /v1/users/{userId}`.

## Run it in production

[The Compose example](../examples/compose.yaml) shows the whole setup. In your own installation:

- Run `roomtree-core-migrate` once per deployment, before the services start. A service refuses to
  start when migrations are missing.
- Put a reverse proxy in front of the services for TLS and rate limits.
- Check `/health/live` to restart a service and `/health/ready` to send it traffic.
- You can run several replicas of a service. They keep no state in memory that matters.
- Back up the `core` database. It holds the users, rooms and roles.

The [service kit](../packages/service-kit/README.md#configuration) lists every variable.
````

- [ ] **Step 3: Check them**

Run: `pnpm --filter @roomtree/service-kit exec vitest run test/docs.test.ts && ./scripts/run-docs.sh docs/integration.md`
Expected: PASS, 1 test, and exit 0 for the commands that create a server key.

Compare every statement in `docs/integration.md` with the spec, sections 4 to 7, 11 and 15. Report a difference instead of guessing which one is right.

- [ ] **Step 4: Commit**

```bash
pnpm fix && pnpm typecheck
git add docs packages/service-kit
git commit -m "docs: add the integration guide and the error reference" -m "Refs #$ISSUE"
```

### Task 6: CI and image publishing

**Goal:** Check every pull request, and publish images for amd64 and arm64 from version tags.

**Files:**

- Create: `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `scripts/check-licenses.mjs`

**Interfaces:**

- Consumes: `pnpm generate` (Task 2), `scripts/run-docs.sh` (Task 4), the Dockerfile (Task 3).
- Produces: the checks `Code`, `Getting started guide` and `Secrets`.

- [ ] **Step 1: Add the license check**

Create `scripts/check-licenses.mjs`:

```js
// Fails when a dependency that we ship has a license we have not accepted.
// Usage: pnpm licenses list --prod --json | node scripts/check-licenses.mjs
import { readFileSync } from 'node:fs';

// Compatible with Apache 2.0. Ask in the pull request before adding one.
const ACCEPTED = [
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MIT',
  'Unlicense',
];

const licenses = JSON.parse(readFileSync(0, 'utf8'));
const refused = Object.entries(licenses).filter(([license]) => !ACCEPTED.includes(license));
for (const [license, packages] of refused) {
  console.error(`${license}: ${packages.map(({ name }) => name).join(', ')}`);
}
if (!Object.keys(licenses).length) throw new Error('The list of licenses is empty');
if (refused.length) process.exit(1);
console.log('All licenses are accepted');
```

Run: `echo '{"GPL-3.0": [{"name": "example"}]}' | node scripts/check-licenses.mjs`
Expected: `GPL-3.0: example`, exit 1.

Run: `pnpm licenses list --prod --json | node scripts/check-licenses.mjs`
Expected: `All licenses are accepted`, exit 0.

- [ ] **Step 2: Add the workflows**

Create `.github/workflows/ci.yml`:

```yaml
name: CI

on:
  pull_request:
  push:
    branches: [main]

# Pull requests from forks run this too, so it never uses secrets.
permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  check:
    name: Code
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm check
      - run: pnpm typecheck
      - run: pnpm test
      - name: The OpenAPI document and the SDK are up to date
        run: pnpm generate && git diff --exit-code
      - name: Migrations match the schema
        run: pnpm --filter @roomtree/core db:generate && test -z "$(git status --porcelain)"
      - name: Licenses
        run: pnpm licenses list --prod --json | node scripts/check-licenses.mjs

  guide:
    name: Getting started guide
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: ./scripts/run-docs.sh docs/getting-started.md
      - name: Logs
        if: failure()
        run: docker compose -f examples/compose.yaml logs

  secrets:
    name: Secrets
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - run: docker run --rm -v "$PWD:/repo:ro" zricethezav/gitleaks:v8.30.1 git /repo --redact --verbose
```

Create `.github/workflows/release.yml`:

```yaml
name: Release

# Publishes the container image when a maintainer pushes a version tag, such as v0.1.0.
on:
  push:
    tags: ["v*.*.*"]

permissions: {}

jobs:
  dashboard:
    name: Dashboard image
    if: github.repository == 'dwozniak8/roomtree'
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: The tag matches the version of the dashboard
        run: test "$GITHUB_REF_NAME" = "v$(jq -r .version apps/dashboard/package.json)"
      - uses: docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1 # v4.4.0
      - uses: docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1
      - uses: docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/metadata-action@dc802804100637a589fabce1cb79ff13a1411302 # v6.2.0
        id: metadata
        with:
          images: ghcr.io/dwozniak8/roomtree-dashboard
          tags: |
            type=semver,pattern={{version}}
            type=semver,pattern={{major}}.{{minor}}
      - uses: docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0
        with:
          context: .
          file: apps/dashboard/Dockerfile
          platforms: linux/amd64,linux/arm64
          push: true
          tags: ${{ steps.metadata.outputs.tags }}
          labels: ${{ steps.metadata.outputs.labels }}
```

- [ ] **Step 3: Check them locally**

```bash
docker run --rm -v "$PWD:/repo:ro" -w /repo rhysd/actionlint:1.7.12
docker run --rm -v "$PWD:/repo:ro" zricethezav/gitleaks:v8.30.1 git /repo --redact --verbose
pnpm generate && git diff --exit-code
pnpm --filter @roomtree/core db:generate && git status --porcelain packages/core
```

Expected: no output from actionlint, `no leaks found`, and no changed files from the last two.

- [ ] **Step 4: Commit**

Use issue #16.

```bash
pnpm fix && pnpm typecheck
git add .github scripts
git commit -m "ci: check pull requests and publish images from tags" -m "Refs #$ISSUE"
```

The workflows run for the first time when the pull request is opened. The controller watches that run and has failures fixed before the merge. Do not push a tag.

### Task 7: Open source files

**Goal:** Tell visitors what Roomtree is, how to contribute, and how to report a vulnerability privately.

**Files:**

- Create: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`

- [ ] **Step 1: Write the files**

Create `README.md`:

````markdown
# Roomtree

Roomtree is a headless workspace that you run yourself: API services for your own application,
with one shared model of users, rooms and permissions. You bring the login and the user interface.

- **Your users stay yours.** Your backend signs a token, and that is the whole integration. There
  are no Roomtree accounts.
- **One tree of rooms.** Permissions are inherited downwards, and private rooms stop them.
- **Plain HTTP.** Every service has the same common routes, an OpenAPI document and a typed SDK.

> [!NOTE]
> Roomtree is in early development, and nothing is released yet. The shared foundation and the
> `dashboard` service work today. Chat comes next, then drive.

## Try it

You need Docker.

```console
git clone https://github.com/dwozniak8/roomtree.git
cd roomtree
docker compose -f examples/compose.yaml up --build --wait
```

Then follow [Getting started](docs/getting-started.md) to list the rooms and create one.

## Documentation

- [Getting started](docs/getting-started.md)
- [Integration guide](docs/integration.md): tokens, rooms and permissions, the server key
- [Error reference](docs/errors.md)
- [OpenAPI document](docs/api/dashboard.yaml) and [SDK](packages/sdk/README.md)
- [Foundation design](docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md)

## What is in this repository

| Path                                           | Contents                                         |
| ---------------------------------------------- | ------------------------------------------------ |
| [`packages/core`](packages/core)               | users, rooms, permissions, events and migrations |
| [`packages/service-kit`](packages/service-kit) | the HTTP server that every service shares        |
| [`packages/sdk`](packages/sdk)                 | typed client                                     |
| [`apps/dashboard`](apps/dashboard)             | the service directory                            |
| [`examples`](examples)                         | Docker Compose and a sample backend              |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems as described in
[SECURITY.md](SECURITY.md), not in a public issue.

Roomtree sends no telemetry. It is available under the [Apache License 2.0](LICENSE).
````

Create `CONTRIBUTING.md`:

````markdown
# Contributing to Roomtree

Thank you for helping. For anything larger than a small fix, please open an issue first, so that we
can agree on the approach before you spend time on it.

## Set up

You need Node.js 24, pnpm 10 and Docker. No accounts or paid services are needed.

```console
pnpm install
pnpm test
```

The tests start PostgreSQL in a container, so Docker must be running.

| Command          | What it does                                                 |
| ---------------- | ------------------------------------------------------------ |
| `pnpm check`     | checks formatting and code style with Biome                  |
| `pnpm fix`       | fixes what Biome can fix; also runs on every commit          |
| `pnpm typecheck` | checks types                                                 |
| `pnpm test`      | builds everything and runs all tests                         |
| `pnpm generate`  | updates the OpenAPI document and the SDK after an API change |

## Before you open a pull request

- Add a test that fails without your change.
- Run `pnpm generate` if you changed a route, and commit the result.
- Describe a new error code in `docs/errors.md`. A test checks this.
- After changing the database schema, run `pnpm --filter @roomtree/core db:generate`.
- Look for a popular package before writing your own solution, but add one only when it clearly
  simplifies the code. Its license must be compatible with Apache 2.0.
- Add a line to `CHANGELOG.md` if users will notice the change.
- Write code, comments and commit messages in English. Commit messages follow
  [Conventional Commits](https://www.conventionalcommits.org/).

CI runs all these checks. By contributing, you agree that your work is licensed under the
[Apache License 2.0](LICENSE), and to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
````

Create `SECURITY.md`:

```markdown
# Security policy

Please do not report security problems in public issues.

Use [the private form](https://github.com/dwozniak8/roomtree/security/advisories/new) instead. Only
the maintainers can read it. Describe what an attacker could do and how to reproduce it. Leave out
real tokens, keys and personal data.

We will confirm that we received your report within a week, keep you informed, and credit you in
the published advisory if you wish.

Until version 1.0, only the latest release gets security fixes.
```

Create `CODE_OF_CONDUCT.md`:

```markdown
# Code of Conduct

This project follows the
[Contributor Covenant, version 2.1](https://www.contributor-covenant.org/version/2/1/code_of_conduct/).
It applies in issues, pull requests and everywhere else the project is represented.

To report a problem privately, use
[the private form](https://github.com/dwozniak8/roomtree/security/advisories/new) and start the
title with "Conduct". Only the maintainers can read it.
```

Create `CHANGELOG.md`:

```markdown
# Changelog

Notable changes to Roomtree. The format follows [Keep a Changelog](https://keepachangelog.com/), and
versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- Users, the room tree, permissions and events, shared by all services
- User tokens signed by your backend, and an optional server key
- The `dashboard` service, with a directory of the running services
- A typed SDK, an integration guide and a Docker Compose example
```

- [ ] **Step 2: Check them**

Open every relative link in the new files, in `docs/` and in the READMEs of the packages: the file and the heading must exist.

Run in `packages/core`, `packages/service-kit` and `packages/sdk`: `pnpm pack --pack-destination <a directory outside the repository>`, then `tar tzf` on the result.
Expected: each archive contains `LICENSE` and no tests.

- [ ] **Step 3: Run everything**

Run: `pnpm check && pnpm typecheck && pnpm test`
Expected: PASS, 121 tests: 45 in `core`, 70 in `service-kit`, 3 in `sdk` and 3 in `dashboard`.

- [ ] **Step 4: Commit**

```bash
pnpm fix && pnpm typecheck
git add README.md CONTRIBUTING.md SECURITY.md CODE_OF_CONDUCT.md CHANGELOG.md
git commit -m "docs: add the README and contribution files" -m "Refs #$ISSUE"
```

- [ ] **Step 5: Hand over to the maintainer**

This step belongs to the controller. Set 1C to done in the "Where this fits" table. Then ask the maintainer to change these GitHub settings, because the files above rely on them:

- turn on private vulnerability reporting, which is off; without it the form in `SECURITY.md` does not work
- require the checks `Code`, `Getting started guide` and `Secrets` before merging to `main`
- add a short repository description
