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

On `SIGINT` or `SIGTERM` the service finishes the requests in progress for up to 8 seconds, then
exits. A second signal exits at once.

### A service with its own database

Add `database`. `DATABASE_URL` is then required, and the service refuses to start when that schema is
outdated. `routes` gets both databases, and `onEvent` gets the events of `core`, such as a deleted
room:

```ts
await runService({
  name: 'chat',
  version: '1.0.0',
  database: { migrationsFolder, migrateCommand: 'roomtree-chat-migrate' },
  routes: (core, own) => async (app) => {},
  onEvent: async (event, own) => {},
});
```

An event can arrive more than once, so handling it again must change nothing. The migration command
is one call of `runMigrationCommand` from `@roomtree/core`.

### A service with further dependencies

A service with its own database can also have variables of its own, another dependency and a
background task:

```ts
await runService({
  name: 'drive',
  version: '1.0.0',
  database: { migrationsFolder, migrateCommand: 'roomtree-drive-migrate' },
  variables: z.object({ S3_BUCKET: z.string('is required') }),
  connect: async (config) => openStorage(config.own.S3_BUCKET),
  routes: (core, own, storage) => async (app) => {},
  onEvent: async (event, own) => {},
  task: { intervalMs: 10_000, run: async (own, storage, signal) => {} },
});
```

- `variables` is checked together with the common variables, so all problems are printed at once. Its
  messages must not contain the values.
- `connect` runs before the service listens. Throw a `StartupError` to stop with a message for the
  operator.
- `task` runs at the start and after every interval, in each replica. `signal` is aborted when the
  service stops, and stopping waits for the task to return.

### A route that takes other bodies than JSON

Call `acceptRawBody(app)` in a plugin of its own, and add the routes there. The body is not read or
limited: the handler reads the stream `request.raw`. When the client disconnects during an upload, the
service logs `upload_interrupted` at the level `info`.

## Rules worth knowing

- Every route declares `config.access`: `public`, `user`, `server` or `any`. A route without it
  stops the service from starting.
- `request.actor` is who performs the request. Pass it to `@roomtree/core`, which checks roles.
- Throw `HttpError` or let a `CoreError` through. Both become `application/problem+json`.
- A new error code needs a status and a title in `src/errors.ts`.
- Request bodies and queries use `z.strictObject`, so that a misspelled field is an error. For a list,
  use `pageQuery` and `pageOf`.
- Never log a request body, a token or a user's profile.

## Configuration

The [integration guide](../../docs/integration.md#configure-the-services) lists every variable.
To create a server key and the hash for `SERVER_KEY_HASHES`:

```sh
KEY=$(openssl rand -hex 32)
printf %s "$KEY" | openssl dgst -sha256 -r | cut -d ' ' -f 1
```
