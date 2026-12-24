# Roomtree chat

Messages in Roomtree rooms, with threads, mentions, attachments and unread counts. The
[chat guide](../../docs/chat.md) shows how to use it, and the
[OpenAPI document](../../docs/api/chat.yaml) lists its routes.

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

## Backups

Back up both databases. If you restore them to different moments, some messages can belong to rooms
that no longer exist. Nobody can read those.
