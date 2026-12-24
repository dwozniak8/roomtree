# Roomtree tasks

Things to do in Roomtree rooms: assigned to people, and with messages, emails and files attached. The
[tasks guide](../../docs/tasks.md) shows how to use it, and the
[OpenAPI document](../../docs/api/tasks.yaml) lists its routes.

## Container

Build it from the repository root:

```sh
docker build -t roomtree-tasks -f apps/Dockerfile --build-arg APP=tasks .
```

Tasks uses two PostgreSQL databases: the shared `core` database, and one of its own. It works without the
other services.
Create the second one yourself, for example with `CREATE DATABASE roomtree_tasks;`. Both can be on the
same server.

The image contains a migration command for each. Run both once per deployment, before the service
starts. If you run several services, `roomtree-core-migrate` is needed only once for all of them:

```sh
docker run --rm -e CORE_DATABASE_URL roomtree-tasks roomtree-core-migrate
docker run --rm -e DATABASE_URL roomtree-tasks roomtree-tasks-migrate
```

Then start the service. Replace the example values with your own:

```sh
docker run -p 3704:3000 \
  -e CORE_DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree \
  -e DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree_tasks \
  -e PUBLIC_URL=https://tasks.example.com \
  -e JWT_ISSUER=https://app.example.com \
  -e JWT_JWKS_URL=https://app.example.com/.well-known/jwks.json \
  roomtree-tasks
```

The [integration guide](../../docs/integration.md#configure-the-services) describes all the variables.

## Backups

Back up both databases. If you restore them to different moments, some tasks can belong to rooms
that no longer exist. Nobody can read those.
