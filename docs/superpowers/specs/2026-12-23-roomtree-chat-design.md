# Roomtree: Chat Design (Stage 2)

Date: 2026-12-23
Status: approved

This document builds on the [foundation design](2026-12-23-roomtree-foundation-design.md). Identity, rooms, roles, errors, lists and deployment work as described there unless this document says otherwise.

## 1. Goal

Chat is the first domain service. It adds messages to the rooms of the foundation and delivers them live. As before, we ship no UI.

**Definition of done:** a developer from outside the team, using only the documentation, starts Docker Compose and lets two people in two windows exchange messages live and see what they have not read.

### Scope

- messages with editing, deletion, history and threads
- live delivery over a WebSocket
- unread counts and mentions
- reactions, typing indicators, presence and search

It is delivered in three plans:

| Plan | Delivers |
|---|---|
| 2A | messages, threads, history, unread counts and mentions over HTTP; image, Compose, documentation |
| 2B | WebSocket, live client in the SDK, example page |
| 2C | reactions, typing, presence, search |

### Out of scope

- storing files (stage 3: drive); messages can point to them with `attachments`
- push and email notifications
- edit history and pinned messages
- reply counts of a thread on its message
- erasing all messages of one person in one request
- voice and video calls

## 2. Decisions

| Topic | Decision |
|---|---|
| Writing and receiving | all writes use HTTP; the WebSocket only delivers changes and carries short-lived signals |
| Replicas | PostgreSQL `LISTEN`/`NOTIFY`; no other infrastructure |
| Message content | `text` that we do not interpret, a list of mentioned users, and the adopter's `metadata` |
| Editing | replaces the content; no history is kept |
| Deletion | erases the content for good and leaves an empty message with `deletedAt` |
| Deleted user | their messages stay, without a profile |
| Unread counts | only for followed rooms |
| Search | PostgreSQL full-text search without language rules |

## 3. Architecture

```
frontend ──(HTTP: write, history)──► chat replica ──► core database (roles)
frontend ◄─(WebSocket: changes)───── chat replica ──► chat database (messages)
                                         ▲                  │
                                         └──(NOTIFY)────────┘
```

- `apps/chat` depends on `service-kit` and `core`. It has its own database, set in `DATABASE_URL`.
- Every request and every delivery checks roles in `core`. The chat database stores no roles.
- The module that notifies replicas has two operations, publish and subscribe. Another transport, such as Redis, can replace it without changing the API.

### Changes to the foundation

- `memberships` gets `added_at`: when the person last went from having no direct role in the room to having one. A later role change or a new token does not move it.
- `core` gets two queries: the access of many users to one room, and the access of one user to many rooms.
- `service-kit` offers token verification outside an HTTP request, for the WebSocket.
- `service-kit` supports services with their own database: `DATABASE_URL`, a schema check at startup, and readiness that covers both databases.

## 4. Data model

| Table | Fields |
|---|---|
| `room_state` | `room_id` (primary key), `last_number`, `deleted_at` |
| `messages` | `id` (UUID), `room_id`, `number`, `change_number`, `author_id`, `client_id`, `text`, `metadata`, `attachments`, `thread_id`, `created_at`, `edited_at`, `deleted_at` |
| `mentions` | `message_id`, `user_id` |
| `reactions` | `message_id`, `user_id`, `emoji`, `created_at` |
| `room_users` | `room_id`, `user_id`, `following` (empty when never chosen), `read_number` (empty when nothing was read) |
| `presence` | `instance_id`, `user_id`, `space_id`, `expires_at` |

### Numbers

Each room has one counter. Every change to a message takes the next number: creation, edit, deletion, a reaction, or a thread being attached or removed.

- `number` is the number of the creation. It orders the messages and never changes.
- `change_number` is the number of the latest change.
- A write locks the `room_state` row until it commits, so numbers in a room have no gaps and follow commit order.

## 5. Messages

### 5.1 API

| Endpoint | Action | Who |
|---|---|---|
| `GET /v1/rooms/{id}/messages` | history, or the changes since a number | `viewer` |
| `POST /v1/rooms/{id}/messages` | new message | `member` |
| `GET /v1/messages/{id}` | one message | `viewer` |
| `GET /v1/messages?ids=…` | up to 100 messages by ID; leaves out what is missing or inaccessible without saying which | `viewer` |
| `PATCH /v1/messages/{id}` | edit | the author, if still a `member` |
| `DELETE /v1/messages/{id}` | delete | the author, if still a `member`, or an `admin` |
| `POST /v1/messages/{id}/thread` | open the thread of a message | `member` |

The server key can use all of these. The access of the caller is that to the message's room; without it, the answer is `404 message_not_found`.

### 5.2 Content

- `text`: up to 10,000 characters. It may be empty only when `metadata` or `attachments` are present.
- `mentions`: up to 50 user IDs. Each must have access to the room, otherwise the answer is `422 mention_without_access`. They are a list, so we never search `text` for names.
- `metadata`: the adopter's JSON object, up to 16 KB, with the same rules as for rooms.
- `attachments`: up to 20 references to things in other services, as described in section 10 of the [drive design](2026-12-23-roomtree-drive-design.md). Chat checks only their format.
- Reading a message returns `authorId`, not a profile. Frontends get names from the member list. A user who no longer has access, or was deleted, is not on that list, so frontends need a fallback name.

### 5.3 Sending

- A client can set `clientId`, up to 100 characters. Sending the same `clientId` again in the same room as the same author returns the first message with `200` instead of creating another with `201`. This also holds when a person mentioned in it has lost access since.
- With a user token, the author is the user. With the server key, `authorId` is optional: it names an existing user, or is left out for a system message without an author.
- Sending a message moves the author's read position to it.

### 5.4 Editing and deleting

- `PATCH` changes only the fields it contains and sets `editedAt`. A new `mentions` or `attachments` list replaces the old one. A deleted message returns `409 message_deleted`.
- With the server key, `PATCH` can edit any message.
- Deletion erases `text`, `metadata`, `attachments`, mentions and reactions in the same transaction. The author, dates, numbers and thread stay. Deleting it again returns `204` and changes nothing.
- Backups of the adopter's database can still contain the content.

### 5.5 History

- Without parameters, the newest messages come first. `cursor` continues with older ones.
- `changedAfter={number}` returns messages whose `change_number` is higher, in the order of that number. A message changed several times appears once, in its current state. Clients use it to catch up.
- Deleted messages are included, without content.
- The response contains `lastNumber`, the room's latest number when it was read.

### 5.6 Threads

A thread is a room of the type `thread` below the message's room. `POST /v1/messages/{id}/thread` creates it, with a `name`, and stores its ID in `threadId`. If the message already has a thread, the endpoint returns that one with `200`.

- The message is locked while the thread is created, so two people cannot create two threads.
- The two databases have no common transaction. A crash between the two writes can leave an empty thread that belongs to no message. An admin can delete it.
- `threadId` is visible to everyone who can read the message, even if the thread has been made private. The ID gives no access.
- Deleting the message keeps its thread. Deleting the thread clears `threadId`.

## 6. Following and unread counts

| Endpoint | Action | Who |
|---|---|---|
| `GET /v1/unread` | followed rooms with something unread | token only |
| `PUT /v1/rooms/{id}/read` | set the read position, as `number` | token only, `viewer` |
| `PUT /v1/rooms/{id}/follow` | follow | token only, `viewer` |
| `DELETE /v1/rooms/{id}/follow` | stop following | token only, `viewer` |

**Who follows a room.** The person's own choice comes first. Without one, they follow the room if they have a direct role in it, which includes its creator. Sending a message sets the choice to following, unless the person has chosen to stop. A mention always sets it to following.

**What is unread.** Messages with a `number` above the read position, except the person's own and deleted ones. Without a read position, counting starts at `added_at`, so a new member does not begin with the whole history. When a mention or `PUT .../follow` makes someone follow a room they have never read, their position is set: just before the mentioning message, or at the latest one. With a direct role, it is set to where the room was at `added_at`.

- `GET /v1/unread` returns `roomId`, `unreadCount`, `mentionCount` and `lastNumber`. Counting stops at 100, so 100 means "100 or more".
- It covers only rooms in the token's space that the person can still access.
- The read position only moves forward and never past `lastNumber`.
- Changing the read position or following sends `unread` to the person's other connections, so their devices agree.
- Read positions are private. No endpoint shows them to other people.
- An edit does not make a message unread again. A mention added by an edit counts if the message is still unread.

## 7. Live delivery

### 7.1 Connection

- The address is `GET /v1/live`. The first message must be `authenticate` with a user token, within 10 seconds. The token is never part of the address, because addresses end up in logs. The server key is not accepted.
- A browser must come from `CORS_ORIGINS`. Clients that send no `Origin` are accepted, because the token is what gives access.
- `authenticate` with a newer token for the same user and space extends the connection. When the token expires, the server closes it.
- Messages are JSON objects with a `type`. An invalid one closes the connection.

| From the client | Meaning |
|---|---|
| `authenticate` | the token, first and before each expiry |
| `open` | start receiving the changes of a room, up to 50 rooms at once |
| `close` | stop receiving them |
| `typing` | the user is typing in an open room (2C) |

| From the server | Meaning |
|---|---|
| `authenticated` | accepted, with the expiry time |
| `opened` | the room is open, with its `lastNumber` |
| `refused` | the room cannot be opened, with an error `code` |
| `change` | `roomId`, `number` and the message in its current state |
| `unread` | `roomId`, `unreadCount` and `mentionCount` of a followed room, whether open or not |
| `closed` | the user has lost access to an open room, or it was deleted |
| `resync` | changes may be missing, for one room or for all |
| `typing`, `presence` | see section 8 (2C) |

| Close code | Meaning |
|---|---|
| `1012` | the service is restarting; connect again after a random delay |
| `4400` | invalid message |
| `4401` | the token is missing, invalid or expired |
| `4403` | the user is disabled or deleted, or the token names another user or space |
| `4408` | the client is too slow; connect again and catch up |

### 7.2 The path of a change

1. The write and `NOTIFY` are in one transaction. The notification contains only the room and the number, so nobody is notified of a write that failed.
2. Each replica reads the message once.
3. The replica asks `core`, in one query, which of its connected users still have access to the room.
4. It sends `change` to those who have the room open and `unread` to those who follow it.

Losing a role, a room becoming private and a disabled user therefore take effect with the next change. A connection that no longer has access receives `closed` at that point.

If `core` or the chat database is unavailable, nothing is delivered. The replica sends `resync` when it works again.

### 7.3 Missing changes

- The numbers of `change` in a room follow each other. A jump means that something is missing, and the client requests `changedAfter` with the last number it has.
- `change` contains the current state, which can already include a later change. A client keeps a message only if its `changeNumber` is higher than the one it has.
- To open a room without a gap, a client sends `open` first, then loads the history, and applies the changes that arrived meanwhile.
- A replica checks its `LISTEN` connection every 15 seconds. After losing it, the replica connects again and sends `resync` to all of its clients.

### 7.4 Limits

- The server pings each connection every 30 seconds and closes it when there is no answer before the next ping.
- When more than 1 MB is waiting for a client, the server closes the connection with `4408`.
- A client message can be at most 16 KB.

`LISTEN` needs a direct connection to PostgreSQL. `DATABASE_URL` cannot point to PgBouncer in transaction mode. PostgreSQL also commits transactions that contain `NOTIFY` one at a time, which limits the number of writes per second in one installation. The documentation says both.

## 8. Reactions, typing, presence and search (plan 2C)

### 8.1 Reactions

| Endpoint | Action | Who |
|---|---|---|
| `PUT /v1/messages/{id}/reactions/{emoji}` | add one's own reaction | token only, `member` |
| `DELETE /v1/messages/{id}/reactions/{emoji}` | take it back | token only, `member` |
| `GET /v1/messages/{id}/reactions` | who reacted, with `userId` and `emoji` | `viewer` |

- `emoji` is one emoji, or a name in the form `:name:` for the adopter's own. A message has at most 50 different ones; more return `422 too_many_reactions`.
- A message contains `reactions`: `emoji`, `count` and `mine`, which is computed for each recipient.
- Repeating a request changes nothing and takes no number. Reactions do not make a message unread, and a deleted message accepts none (`409 message_deleted`).

### 8.2 Typing

A client sends `typing` at most every 3 seconds; more frequent signals are ignored. It needs the role `member`. Others with the room open receive the user ID and remove it after 6 seconds without a new signal. Nothing is stored.

### 8.3 Presence

A person is online while they have at least one connection. There is no "away" state and no time of the last visit.

- `GET /v1/rooms/{id}/presence` lists the IDs of people who are online and have access to the room. It needs `viewer`. With a room open, changes arrive as `presence`.
- Presence is limited to the space of the token that opened the connection.
- A person goes offline 10 seconds after their last connection ends, so a short interruption is not visible.
- Each replica renews its rows every 20 seconds. After a crash, they expire within 60 seconds.

### 8.4 Search

`GET /v1/search?q=…` needs a user token and searches the rooms in the token's space that the person can access. With `roomId`, it searches that room and the accessible rooms below it.

- A message matches when it contains every word. Case and diacritics do not matter, and the last word can be incomplete. The newest messages come first.
- It searches `text` only, not `metadata`. Deleted messages are never found.
- It knows no grammar, because PostgreSQL has no rules for many languages, Polish among them. `invoice` finds `invoice`, but not `invoicing`; `invoic` finds both.
- It uses the PostgreSQL extension `unaccent`, which the migration creates. The documentation names the privilege this needs.

## 9. Cleaning up

Chat reads the `core` events with the consumer that `core` already provides.

| Event | Action |
|---|---|
| `room.deleted` | delete the room's messages, mentions, reactions and `room_users`; clear `threadId` where it was a thread; mark `room_state` as deleted |
| `user.deleted` | delete the person's reactions, mentions of them, their `room_users` and `presence`; their messages stay |

- A write to a room that is marked as deleted returns `404`. A message that was sent while its room was being deleted therefore cannot stay behind.
- Cleaning up after a user takes no numbers. Clients see it when they load the messages again.
- `core` refuses access to a deleted room at once, before the cleanup runs.

## 10. Errors

New codes, each with a description in the error reference:

| Code | Status |
|---|---|
| `author_not_allowed` | `403` |
| `empty_message` | `422` |
| `message_not_found` | `404` |
| `not_message_author` | `403` |
| `message_deleted` | `409` |
| `mention_without_access` | `422` |
| `too_many_reactions` | `422` |
| `too_many_open_rooms` | `422`, only in `refused` |

If either database is down, requests return `503`. `refused` on the WebSocket uses the same codes. Logs never contain message content, search terms or tokens.

## 11. Documentation and SDK

- `docs/api/chat.yaml` is the OpenAPI document of the service. `docs/api/chat-live.yaml` is an AsyncAPI document, generated from the same schemas that check the messages. CI rejects a change if either is out of date.
- The SDK gets `@roomtree/sdk/chat`, with a typed client for the chat document and a live client. The live client renews the token, connects again with a growing, random delay, and catches up after a gap. `@roomtree/sdk` itself does not change, so each service has its own types.
- The integration guide gets a page about chat: sending, opening a room without gaps, unread counts, and the limits in section 7.4.

## 12. Deployment

- The image is `roomtree-chat`. It contains `roomtree-chat-migrate`, which a deployment runs once before the service starts, after `roomtree-core-migrate`.
- The rules for `core` migrations also apply to the chat database.
- The Compose example gets a second database, the chat service and a small page on which two people can talk.
- The two databases are backed up separately. If they are restored to different moments, messages can refer to rooms that do not exist; nobody can read those.

## 13. Testing

- **Replicas:** real PostgreSQL and two running replicas; a message sent to one reaches the clients of the other.
- **Interruptions:** a client, a replica and a `LISTEN` connection that drop; afterwards nothing is missing and nothing appears twice.
- **Access:** each way of losing access while connected: a removed role, a room made private, a disabled user, a deleted room and an expired token.
- **Information disclosure:** a message in an inaccessible room and one that does not exist give the same answer. Search, unread counts, presence and mentions reveal nothing about inaccessible rooms.
- **Numbers:** many people writing to one room at once; no gaps and no repeats.
- **Deletion:** no content of a deleted message is left in any table, and writing to a room while it is deleted leaves nothing behind.
- **Following:** a new member, someone with an inherited role, a mention after they stopped following, and a new token with the same role.
- **Load:** 1,000 connections to one replica, 100 of them with the same room open. The documentation states the measured delivery time and memory use.
- **End to end:** two people exchange messages on Docker Compose in CI.
