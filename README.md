# Roomtree

Roomtree is a headless workspace that you run yourself: API services for your own application,
with one shared model of users, rooms and permissions. You bring the login and the user interface.

- **Your users stay yours.** Your backend signs a token, and that is the whole integration. There
  are no Roomtree accounts.
- **One tree of rooms.** Permissions are inherited downwards, and private rooms stop them.
- **Plain HTTP.** Every service has the same common routes, an OpenAPI document and a typed SDK.

> [!NOTE]
> Roomtree is in early development, and nothing is released yet. The shared foundation and the
> `dashboard` service work today. Chat comes next, then drive.

## Try it

You need Git and Docker with Compose v2, and the ports 3000 and 4000 must be free.
[Getting started](docs/getting-started.md) also needs `curl` and `jq`.

```console
git clone https://github.com/dwozniak8/roomtree.git
cd roomtree
docker compose -f examples/compose.yaml up --build --wait
```

These commands are step 1 of Getting started. Continue with
[step 2, get a token](docs/getting-started.md#2-get-a-token), then list the rooms and create one.

## Documentation

- [Getting started](docs/getting-started.md)
- [Integration guide](docs/integration.md): tokens, rooms and permissions, the server key
- [Error reference](docs/errors.md)
- [OpenAPI document](docs/api/dashboard.yaml) and [SDK](packages/sdk/README.md)
- [Foundation design](docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md)

## What is in this repository

| Path                                           | Contents                                         |
| ---------------------------------------------- | ------------------------------------------------ |
| [`packages/core`](packages/core)               | users, rooms, permissions, events and migrations |
| [`packages/service-kit`](packages/service-kit) | the HTTP server that every service shares        |
| [`packages/sdk`](packages/sdk)                 | typed client                                     |
| [`apps/dashboard`](apps/dashboard)             | the service directory                            |
| [`examples`](examples)                         | Docker Compose and a sample backend              |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems as described in
[SECURITY.md](SECURITY.md), not in a public issue.

Roomtree sends no telemetry. It is available under the [Apache License 2.0](LICENSE).
