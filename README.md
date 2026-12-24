<img src="docs/logo.svg" alt="" width="72">

# Roomtree

Roomtree is a headless workspace that you run yourself: API services for your own application,
with one shared model of users, rooms and permissions. You bring the login and the user interface.

- **Your users stay yours.** Your backend signs a token, and that is the whole integration. There
  are no Roomtree accounts.
- **One tree of rooms.** Permissions are inherited downwards, and private rooms stop them.
- **Plain HTTP.** Every service has the same common routes, an OpenAPI document and a typed SDK.

> [!NOTE]
> Roomtree is in early development, and nothing is released yet. The shared foundation and the
> `dashboard` service work today, and so do `chat` over HTTP, `drive` with files and folders, files in
> chat messages and emails, reading and sending with `mail`, and `tasks` made from any of them. Live delivery for chat comes next.

## Try it

You need Git and Docker with Compose v2, and the ports 3700 to 3704 and 3710 must be free.
[Getting started](docs/getting-started.md) also needs `curl` and `jq`.

```console
git clone https://github.com/roomtree-dev/roomtree.git
cd roomtree
docker compose -f examples/compose.yaml up --build --wait
```

Then open <http://localhost:3710>. The [example page](examples/README.md) lets you play four people who
write to each other, share files, read and send mail, and turn all of it into tasks, and shows the HTTP requests of what they do.

> [!WARNING]
> The backend of the example gives a token to anyone who asks. It listens only on your computer. Never
> deploy it.

These commands are also step 1 of Getting started. Continue with
[step 2, get a token](docs/getting-started.md#2-get-a-token), then list the rooms and create one.

## Documentation

- [Getting started](docs/getting-started.md)
- [Integration guide](docs/integration.md): tokens, rooms and permissions, the server key
- [Chat guide](docs/chat.md): messages, attachments, history and unread counts
- [Drive guide](docs/drive.md): files, folders and uploading directories
- [Mail guide](docs/mail.md): assigning mailboxes, showing messages safely, sending each only once, and
  files from drive
- [Tasks guide](docs/tasks.md): tasks made from messages, emails and files, and a person's own list
- [Error reference](docs/errors.md)
- [API reference](https://roomtree-dev.github.io/api/) on the [website](https://roomtree-dev.github.io/)
- OpenAPI documents of [`dashboard`](docs/api/dashboard.yaml), [`chat`](docs/api/chat.yaml),
  [`drive`](docs/api/drive.yaml), [`mail`](docs/api/mail.yaml) and [`tasks`](docs/api/tasks.yaml), and the
  [SDK](packages/sdk/README.md)
- Designs of the [foundation](docs/superpowers/specs/2026-12-23-roomtree-foundation-design.md),
  [chat](docs/superpowers/specs/2026-12-23-roomtree-chat-design.md),
  [drive](docs/superpowers/specs/2026-12-23-roomtree-drive-design.md),
  [mail](docs/superpowers/specs/2026-12-23-roomtree-mail-design.md) and
  [tasks](docs/superpowers/specs/2026-12-23-roomtree-tasks-design.md)

## What is in this repository

| Path                                           | Contents                                         |
| ---------------------------------------------- | ------------------------------------------------ |
| [`packages/core`](packages/core)               | users, rooms, permissions, events and migrations |
| [`packages/service-kit`](packages/service-kit) | the HTTP server that every service shares        |
| [`packages/sdk`](packages/sdk)                 | typed client                                     |
| [`apps/dashboard`](apps/dashboard)             | the service directory                            |
| [`apps/chat`](apps/chat)                       | messages, threads and unread counts              |
| [`apps/drive`](apps/drive)                     | files and folders in an S3-compatible storage    |
| [`apps/mail`](apps/mail)                       | reads and sends with your own mail server        |
| [`apps/tasks`](apps/tasks)                     | things to do, with messages and files attached   |
| [`examples`](examples)                         | Docker Compose, a sample backend and a page      |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems as described in
[SECURITY.md](SECURITY.md), not in a public issue.

Roomtree sends no telemetry. It is available under the [Apache License 2.0](LICENSE).
