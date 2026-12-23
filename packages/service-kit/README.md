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
