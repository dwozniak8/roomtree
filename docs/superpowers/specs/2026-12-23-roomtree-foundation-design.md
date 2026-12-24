# Roomtree: Foundation Design (Stage 1)

Date: 2026-12-23
Status: approved

## 1. Goal

Roomtree is a headless workspace: a set of API containers (chat, drive and more to come) that adopters run themselves and plug into their own backend and frontend. We ship no UI, login or registration.

In this document, the **adopter** is the person or company integrating Roomtree, and a **user** is an end user of the adopter's application.

The foundation covers what every service relies on: identity from the adopter's JWT, a room tree with permissions, a shared service skeleton, documentation, and the first container, `dashboard`.

**Definition of done:** a developer from outside the team, using only the documentation, starts Docker Compose, issues a token with `roomId` and `role`, lists the available rooms and creates a child room. They do not need a server key for this.

### Out of scope

- messages, WebSockets and AsyncAPI (stage 2: chat)
- files and S3 storage (stage 3: drive)
- UI
- multiple adopters in one installation
- moving rooms between branches
- TLS and rate limiting, which belong to the adopter's reverse proxy

## 2. Decisions

| Topic | Decision |
|---|---|
| Hosting | self-hosted by the adopter; one installation serves one adopter |
| Identity | JWT signed by the adopter's backend |
| Minimal integration | the adopter's backend only issues tokens; the server key is optional |
| Source of truth for access | membership in the `core` database; a token with a `role` claim can create or change it |
| Room structure | a tree with unlimited depth; a space is the root, and a thread is also a room |
| Permissions | inherited downwards; a private room stops inheritance |
| Routing | every service has its own address; the dashboard is an optional directory, not a proxy |
| Data | a shared `core` database and a separate domain database per service |
| Technology | TypeScript, Fastify, PostgreSQL, Drizzle, pnpm monorepo |
| Migrations | one deliberate deployment step per database; services never migrate the shared database |
| Project model | open source, Apache 2.0 |

## 3. Architecture

```
adopter's backend ──(issues JWT)──► adopter's frontend
adopter's backend ──(server key, optional)──► any service
adopter's frontend ──(JWT)──► chat / drive / dashboard
                                   │
                                   ├──► core database (shared)
                                   └──► domain database (that service only)
```

```
packages/core/         users, rooms, permissions, events, migrations
packages/service-kit/  JWT, keys, errors, logs, OpenAPI, health, common routes
packages/sdk/          typed client generated from OpenAPI
apps/dashboard/        service directory container
examples/              Docker Compose and a sample adopter backend
docs/                  integration guide, API and error code reference
```

- **`core`** knows nothing about HTTP. It exposes room and user operations and role checks.
- **`service-kit`** depends on `core`. It creates a Fastify server with all common routes, and each service adds its own.
- **`dashboard`** depends on `service-kit` and adds only the service directory. It has no domain database.

A service may depend on the `core` database, but never needs another service to work. It may use another one for an optional function, only through its public API and with the token of the person who made the request. The rules are in section 3 of the [mail design](2026-12-23-roomtree-mail-design.md). A dashboard outage disables only service discovery.

## 4. Authentication

### 4.1 User token

The frontend sends `Authorization: Bearer <JWT>` directly to each service. There is no token exchange and no session.

| Claim | Required | Meaning |
|---|---|---|
| `iss` | yes | matches `JWT_ISSUER` |
| `aud` | yes | contains `roomtree` |
| `sub` | yes | user ID in the adopter's system |
| `roomId` | yes | starting room: an ID from the adopter's system (`external_id`) or an ID assigned by Roomtree |
| `name` | yes | display name |
| `iat`, `exp` | yes | issue and expiry time |
| `role` | no | role granted in the `roomId` room: `viewer`, `member` or `admin` |
| `roomName` | no | name of the space if the token creates it; defaults to the value of `roomId` |
| `email`, `avatarUrl` | no | profile |

- Allowed algorithms: RS256, ES256, EdDSA. HS256 and `none` are rejected.
- The public key comes from `JWT_JWKS_URL` or `JWT_PUBLIC_KEY`; exactly one of them is set.
- An unknown `kid` triggers a JWKS refetch, at most once every 30 seconds.
- Clock tolerance is 30 seconds, including for an `iat` in the future. The recommended token lifetime is 15 minutes.

**Scope.** `roomId` alone, without `role`, grants no access. It determines the space the token is limited to. Resources in other spaces return `404`, even if the user belongs to them.

**Room lookup.** `roomId` is matched first against `external_id`, then against the Roomtree ID. If the room does not exist:

- a token with `role` creates a space whose `external_id` equals `roomId`; concurrent requests create only one
- a token without `role` returns `403 token_room_not_found`

**Role from the token.** A token with `role` writes a membership in the `roomId` room. The latest change wins: the token takes effect only if its `iat` is later than the last change to that membership, including its removal. Therefore:

- an old token cannot restore a removed member or an earlier role
- a new token with `role` overrides a role set in the application, even with a lower one, and can restore a removed person; the adopter's backend has the final say

A backend that wants to leave role management to the application omits `role` after first adding the user.

**Deleted rooms.** A token issued before a room was deleted does not recreate it. A newer token with `role` can create a space with the same `external_id`, but it will be empty. An ID assigned by Roomtree is never reused. In both cases a refusal is `403 token_room_not_found`.

**Profile.** The first valid token creates the user. Later tokens update the profile only if their `iat` is newer than the last update. A missing optional claim does not clear the stored value.

### 4.2 Server key (optional)

Needed only for operations without a user present: revoking access immediately, deleting a user or a space, and adding people who have not signed in yet. Without a configured key, the routes in section 7.2 return `401`.

- Sent in the `X-Roomtree-Key` header, for server-to-server communication only.
- Random, at least 256 bits. `SERVER_KEY_HASHES` holds SHA-256 hashes; multiple values allow rotation.
- Compared in constant time.
- Grants full access to all spaces.
- A request with both a token and a key returns `400`.

### 4.3 Revoking access

- Removing a membership takes effect from the next request.
- A backend without a server key revokes access by no longer issuing tokens, so this takes effect only once the last one expires.
- A disabled user gets `403 user_disabled` across the whole installation.
- Deleting a user erases the profile and memberships but keeps the ID with a deletion date. Otherwise a still-valid token would recreate the account. Such a user gets `403 user_deleted` until the adopter's backend creates them again using the server key.

## 5. Data model (`core`)

| Table | Fields |
|---|---|
| `users` | `id` (= `sub`, primary key), `name`, `email`, `avatar_url`, `profile_updated_at`, `disabled_at`, `deleted_at` |
| `rooms` | `id` (UUID), `parent_id`, `space_id`, `path` (array of IDs from the root to the room, inclusive), `access_root_id`, `type`, `name`, `is_private`, `external_id`, `metadata`, `created_by`, `created_at`, `updated_at` |
| `memberships` | `room_id`, `user_id`, `role`, `updated_at`, `added_at` (when the person last went from no direct role to having one); primary key (`room_id`, `user_id`). After removal, the row stays with an empty role |
| `deleted_rooms` | `id`, `external_id`, `deleted_at` |
| `events` | `id` (increasing), `type`, `payload`, `created_at` |
| `event_cursors` | `service`, `last_event_id` |
| `services` | `name`, `public_url`, `version`, `last_seen_at` |

- `type` is `space`, `room` or `thread`. Only a `space` has no parent. `room` and `thread` can be nested freely; they differ only in what they mean to the adopter.
- `external_id` is optional and unique across the installation. A duplicate returns `409 external_id_conflict`. Only the server key or a token that creates a space can set it; otherwise a user could claim the ID of someone else's space.
- `metadata` is the adopter's JSON object, up to 16 KB. Roomtree does not interpret it.
- A space cannot be marked private, because it is always where inheritance starts.

## 6. Permissions

| Role | Permissions |
|---|---|
| `viewer` | read |
| `member` | the above, plus creating content and child rooms |
| `admin` | the above, plus managing members, settings and deletion |

### 6.1 Resolving a role

`access_root_id` points to the nearest private room on the path, going up from the room itself, or to the space if there is none.

A user's role is the highest of their roles in the rooms on the path from `access_root_id` to the given room, inclusive. No rows with a role means no access.

Access never passes upwards or across a private room boundary.

### 6.2 Rules

- A room's creator becomes its admin. This does not apply to the server key.
- An admin of a parent room cannot see private child rooms they have not been added to.
- Inherited access cannot be revoked in a child room. Remove the membership higher up or make the child room private.
- A person who makes a room private becomes its direct admin, so they do not lose access. The change recalculates `access_root_id` for the whole branch in one transaction.
- An admin can add only a person who has access to some room in that space. Otherwise they get `422 user_not_in_space`, with no indication of whether that person exists. The server key can add any existing user.
- A one-to-one conversation is a private room with two people.

Creating a child room, changing privacy and deleting a branch lock the space row: the first with a shared lock, the others exclusively. This prevents a child room from being created while its branch is changing.

### 6.3 Deletion

- Deletion is permanent and covers the whole branch.
- If the branch contains rooms the admin cannot access, the API returns `409 contains_private_rooms`. Only the server key can delete it.
- Only the server key can delete an entire space.

## 7. API

All routes in 7.1 and 7.2 behave identically in every service.

### 7.1 User token or server key

| Endpoint | Action | Minimum role |
|---|---|---|
| `GET /v1/me` | profile, starting room and role; token only | none |
| `GET /v1/rooms` | accessible rooms whose parent is inaccessible or absent; token only | none |
| `GET /v1/rooms/{id}` | room details | `viewer` |
| `GET /v1/rooms/{id}/children` | accessible direct child rooms | `viewer` |
| `POST /v1/rooms/{id}/children` | new child room, optionally with a list of members; `externalId` with the key only | `member` |
| `PATCH /v1/rooms/{id}` | `name`, `isPrivate`, `metadata` | `admin` |
| `DELETE /v1/rooms/{id}` | delete the branch | `admin` |
| `GET /v1/rooms/{id}/members` | direct and inherited members | `viewer` |
| `PUT /v1/rooms/{id}/members/{userId}` | add a member or change their role | `admin` |
| `DELETE /v1/rooms/{id}/members/{userId}` | remove a direct membership | `admin` |

- When the user has no access to the starting room, `GET /v1/me` returns the profile with a null room and role.
- If the parent is inaccessible, `parentId` is `null`. The API does not reveal the path or the names of rooms above.
- `spaceId` is always present, also for a user who has access to a room but not to its space. This is safe: the token is already limited to that space, and the ID gives no access.
- The member list includes email addresses only when the server key is used.

### 7.2 Server key only

| Endpoint | Action |
|---|---|
| `POST /v1/spaces`, `GET /v1/spaces` | create and list spaces; the list has an `externalId` filter |
| `PUT /v1/users/{userId}` | create, update, disable or restore; without `disabled`, a blocked user stays blocked |
| `GET /v1/users/{userId}` | profile and state |
| `DELETE /v1/users/{userId}` | delete |

`userId` is always the `sub` value, URL-encoded.

### 7.3 Dashboard

| Endpoint | Action | Access |
|---|---|---|
| `GET /v1/services` | name, address, version, state | token or key |
| `DELETE /v1/services/{name}` | remove an uninstalled service from the directory | key |

### 7.4 Conventions

- Lists use a cursor: `limit` (default 50, maximum 200) and `cursor`; the response contains `items` and `nextCursor`.
- Dates are ISO 8601 UTC and field names are camelCase.
- A thing in one service points to things in others with `attachments`, a list of `type` and `id`, as described in section 10 of the [drive design](2026-12-23-roomtree-drive-design.md). A service lets clients load its own things by ID, up to 100 at once, and leaves out what is missing or inaccessible.
- Routes that take query parameters reject unknown ones with `400`, so that a misspelled filter is not ignored.
- CORS allows only the origins in `CORS_ORIGINS`.
- Breaking changes go to `/v2`.

## 8. Service registry

At startup and every 20 seconds, each service writes its name, `PUBLIC_URL`, version and the time to `services`. Replicas share a name and address. After 60 seconds without a write, the state changes from `available` to `unavailable`. A failed write is logged and does not stop the service.

Adopters can skip the dashboard and store service addresses in their own configuration.

## 9. Events

There are no foreign keys between databases, so services clean up their data based on the `events` table.

- Stage 1 defines `room.deleted` (one for each room in the branch) and `user.deleted`.
- An event is created in the same transaction as the change. Writes are serialized with a lock so that ID order matches commit order and a cursor never skips anything.
- A service processes events in order, at least once, so handling must be idempotent. Replicas of one service share a cursor.
- A new service starts from the latest event, because it has no data to delete yet.
- Events are not pruned for now.

`core` provides a ready-made consumer. The dashboard does not use it, so in stage 1 it is exercised by tests.

## 10. Errors and failures

The format follows RFC 9457 (`application/problem+json`) with the fields `type`, `title`, `status`, `code` and `requestId`. `type` is `urn:roomtree:error:<code>`. Validation errors also include `errors`, a list of fields. `code` is stable between minor versions, also before 1.0, while `title` can change.

Requests that are not valid HTTP never reach a route and are the only exception.

| Status | Meaning |
|---|---|
| `400` | malformed request |
| `401` | missing, invalid or expired token or key |
| `403` | insufficient role, disabled or deleted user, invalid room in the token |
| `404` | the resource does not exist or is not accessible; both look the same |
| `409` | conflict |
| `413`, `415` | request body too large, or not JSON |
| `422` | well-formed request that cannot be carried out |
| `500` | unexpected error, with no details for the client |
| `503` | a dependency is unavailable |

- **The `core` database is down:** `503`. A service never grants access without checking.
- **JWKS does not respond:** the last fetched keys are used, by default for up to an hour after the last successful fetch. After that, `503`. Meanwhile, a token signed with an unknown key gets `503` rather than `401`.
- Logs are JSON and include `requestId`. They contain no tokens, keys or profile data.

## 11. `core` migrations

- They have one owner: the `roomtree-core-migrate` command from `core`. A deployment runs it once, before the services start.
- Services never change the shared schema. At startup they only check it, and refuse to start if migrations are missing.
- The schema is defined in TypeScript with Drizzle, which generates the SQL migrations and applies them.
- Until the first release, the initial migration may be regenerated and databases recreated. The rules below apply afterwards.
- They are forward-only and must be compatible with the previous minor version of the services. Dropping a column therefore takes two releases.
- A service that encounters a newer schema starts and logs a warning.

## 12. Configuration

| Variable | Required | Description |
|---|---|---|
| `CORE_DATABASE_URL` | yes | shared database |
| `DATABASE_URL` | in domain services | the service's database; not used by the dashboard |
| `PUBLIC_URL` | yes | address published in the directory |
| `JWT_ISSUER` | yes | expected `iss` |
| `JWT_JWKS_URL` or `JWT_PUBLIC_KEY` | exactly one | the adopter's keys |
| `SERVER_KEY_HASHES` | no | comma-separated key hashes; without them the server API is disabled |
| `CORS_ORIGINS` | no | allowed frontend origins; none by default |
| `JWKS_MAX_STALE_SECONDS` | no | defaults to 3600 |
| `PORT`, `LOG_LEVEL` | no | default to 3000 and `info` |

With invalid configuration, a service does not start and prints all problems at once, without secret values.

## 13. Documentation

- OpenAPI is generated from the route schemas that validation also uses.
- The specification and SDK are committed to the repository. CI rejects a change if they are out of date.
- The integration guide starts with the token-only path. It covers setup, issuing JWTs, the optional server API, the room model and permissions.
- Every error code has a description of its cause and solution.
- CI runs the examples from the guide.

## 14. Testing

- **Permissions:** unit tests, plus random trees and operations whose results are compared with a simple reference implementation.
- **Integration:** real PostgreSQL in a container, no database mocks.
- **Tokens:** expiry, bad signature, `iss`, `aud`, disallowed algorithm, key rotation, another space, disabled and deleted users.
- **Role from the token:** concurrent space creation, role change, an old token after a member or room is removed, a user attempting to set `externalId`.
- **Information disclosure:** inaccessible and nonexistent rooms produce the same response, except for `requestId`.
- **Concurrency:** creating a child room while its branch is changing privacy or being deleted; event order.
- **Migrations:** a schema change without a migration, a service starting on an outdated schema, and the previous version running on the new schema.
- **End to end:** the definition-of-done scenario runs in CI on Docker Compose.

## 15. Deployment

- Images for amd64 and arm64, running without root privileges, versioned with SemVer.
- `/health/live` checks the process, and `/health/ready` also checks the `core` database.
- Services keep no in-memory state that correctness depends on, so multiple replicas can run.
- The sample Compose file contains PostgreSQL, one-off migration jobs that must succeed before the services start, the services and a small adopter backend that issues tokens.

## 16. Open source

- Code, documentation and images are public under Apache 2.0. Packages and images include the license text.
- All repository content is in English.
- Dependencies must have licenses compatible with Apache 2.0. CI checks this.
- The repository contains `README`, `CONTRIBUTING`, `CODE_OF_CONDUCT`, `SECURITY` with a private channel for reporting vulnerabilities, and `CHANGELOG`.
- The project can be built, run and tested locally without accounts, paid services or access to our infrastructure.
- CI for pull requests from forks has no access to secrets. Publishing works only from the main repository.
- The repository contains no secrets. Keys in examples are generated at runtime, and CI scans changes for leaks.
- Services send no telemetry.
