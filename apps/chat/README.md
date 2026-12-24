# Roomtree chat

Messages in Roomtree rooms, with threads, mentions, attachments and unread counts, delivered live. The
[chat guide](../../docs/chat.md) shows how to use it, the [OpenAPI document](../../docs/api/chat.yaml) lists
its routes, and the [AsyncAPI document](../../docs/api/chat-live.yaml) describes the live connection.

## Container

Build it from the repository root:

```sh
docker build -t roomtree-chat -f apps/Dockerfile --build-arg APP=chat .
```

Chat uses two PostgreSQL databases: the shared `core` database, and one of its own for messages.
Create the second one yourself, for example with `CREATE DATABASE roomtree_chat;`. Both can be on the
same server.

The image contains a migration command for each. Run both once per deployment, before the service
starts. If you run several services, `roomtree-core-migrate` is needed only once for all of them:

```sh
docker run --rm -e CORE_DATABASE_URL roomtree-chat roomtree-core-migrate
docker run --rm -e DATABASE_URL roomtree-chat roomtree-chat-migrate
```

Then start the service. Replace the example values with your own:

```sh
docker run -p 3701:3000 \
  -e CORE_DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree \
  -e DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree_chat \
  -e PUBLIC_URL=https://chat.example.com \
  -e JWT_ISSUER=https://app.example.com \
  -e JWT_JWKS_URL=https://app.example.com/.well-known/jwks.json \
  roomtree-chat
```

The [integration guide](../../docs/integration.md#configure-the-services) describes all the variables.

## Live connections

- **`DATABASE_URL` must lead directly to PostgreSQL,** or to a pooler that keeps one connection for each client.
  Chat hears of new messages with `LISTEN`, which does not work through PgBouncer in transaction mode. Each replica
  uses one connection for it, besides the ten of its pool. Every 15 seconds it sends a notice to itself. If that
  does not arrive, it logs `Lost the connection for notices` with the reason, and nothing is delivered live.
- **Run as many replicas as you like.** They tell each other about changes through the database, and a client can
  connect to any of them.
- PostgreSQL commits transactions with `NOTIFY` one at a time. In our measurement on one laptop, 50 writers reached
  about 1,700 writes per second in 50 rooms and 500 in one room, which is 11 to 15 % less than without `NOTIFY`.
- Idle connections are cheap: in the same measurement the process grew from 161 MB to 295 MB with 10,000 of them.
  Messages that wait for slow clients come on top, see the limits in [the chat guide](../../docs/chat.md).
- Your proxy has to pass the connection on, see [the chat guide](../../docs/chat.md#your-proxy).
- When the service stops, it tells its clients to connect again. They do so after different pauses, so another
  replica is not asked by all of them at once.

## Backups

Back up both databases. If you restore them to different moments, some messages can belong to rooms
that no longer exist. Nobody can read those.

Restart chat after you have restored its database. Clients that connect again notice that a room has gone back, and
load it again. They cannot notice it if the room has already had as many new changes as were lost: then people have
to reload the page.
