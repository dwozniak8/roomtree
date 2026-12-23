# Chat over HTTP (plan 2A)

**Spec:** [the chat design](../specs/2026-12-23-roomtree-chat-design.md), sections 3 to 6 and 9 to 13 without the live parts. **Issue:** [#31](https://github.com/dwozniak8/roomtree/issues/31).

This is a record of what was built and decided, not a list of steps.

| Plan | Delivers | State |
|---|---|---|
| **2A (this one)** | messages, threads, history, unread counts and mentions over HTTP; image, Compose, documentation | done |
| 2B | WebSocket, live client in the SDK, example page | not started |
| 2C | reactions, typing, presence, search | not started |

## What changed

- **`core`:** queries for the access of many users to one room and of one user to many rooms; `memberships.added_at`; one migration command that services with their own database share.
- **`service-kit`:** `DATABASE_URL`, a schema check and readiness for a service's own database, and the events of `core`.
- **`apps/chat`:** the service.
- **`apps/Dockerfile`:** one file for the images of all services, chosen with `APP`.

## Decisions

- **`reactions` and `presence` have no tables yet.** Plan 2C adds them with a migration, so 2A contains no unused schema.
- **The SDK does not cover the messages of chat yet.** `@roomtree/sdk/chat` comes in 2B, together with the live client that shares its types.
- **Until 2B, clients ask for changes** with `changedAfter`. The live connection will use the same numbers, so clients keep this code for catching up.
- **`author_not_allowed` and `empty_message`** were added to the errors of the spec.

- **A deleted user who is restored at once still loses their mentions and read positions.** Erasing a person has to work, even when chat handles the event after the restoration.

## Left for later

- A message that is being sent while its author or a mentioned person is deleted can leave their ID in `mentions` or `room_users`. The message then still lists the ID of the deleted person among its `mentions`; there is no profile behind it.
- If a new thread is deleted before its message has stored the thread's ID, `POST /v1/messages/{id}/thread` answers `message_not_found` once. Repeating it works.
- **2B:** state in the documentation that `DATABASE_URL` cannot point to PgBouncer in transaction mode, and that `NOTIFY` limits writes per second. Neither applies before `LISTEN` is used.
