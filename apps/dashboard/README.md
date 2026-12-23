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
