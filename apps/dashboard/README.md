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

Then start the dashboard. Replace the example values with your own:

```sh
docker run -p 3000:3000 \
  -e CORE_DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree \
  -e PUBLIC_URL=https://dashboard.example.com \
  -e JWT_ISSUER=https://app.example.com \
  -e JWT_JWKS_URL=https://app.example.com/.well-known/jwks.json \
  roomtree-dashboard
```

| Required variable                  | Meaning                                             |
| ---------------------------------- | --------------------------------------------------- |
| `CORE_DATABASE_URL`                | `postgres://` URL of the shared `core` database     |
| `PUBLIC_URL`                       | address of this service, published in the directory |
| `JWT_ISSUER`                       | expected `iss` claim of user tokens                 |
| `JWT_JWKS_URL` or `JWT_PUBLIC_KEY` | your JWKS address or PEM public key; exactly one    |

The optional variables, such as `SERVER_KEY_HASHES` for the server key, are described under
[Configuration](../../packages/service-kit/README.md#configuration) of the service kit.
