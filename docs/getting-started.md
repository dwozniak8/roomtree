# Getting started

Run Roomtree on your computer, get a user token, list the rooms and create one. You need Git,
Docker with Compose v2, `curl` and `jq`. The ports 3700 to 3704 and 3710 must be free.

CI runs the `sh` blocks on this page, in order.

## 1. Start the example

```console
git clone https://github.com/roomtree-dev/roomtree.git
cd roomtree
```

```sh
docker compose -f examples/compose.yaml up --build --wait
```

This starts PostgreSQL, prepares its databases and runs six servers:

- `http://localhost:3700` is the Roomtree `dashboard`. It has the routes that every Roomtree
  service has, and a directory of the services.
- `http://localhost:3701` is the Roomtree `chat`. [Its guide](chat.md) shows how to send messages.
- `http://localhost:3702` is the Roomtree `drive`. [Its guide](drive.md) shows how to share files. It
  keeps them in a storage container that only drive can reach.
- `http://localhost:3703` is the Roomtree `mail`. [Its guide](mail.md) shows how to read messages. They
  are on a mail server that only mail can reach, and that cannot send anything.
- `http://localhost:3704` is the Roomtree `tasks`. [Its guide](tasks.md) shows how to make a task from a
  message.
- `http://localhost:3710` is [a small backend](../examples/backend/server.js) that stands in for
  yours. It signs user tokens. Its `/token` route signs a token for anyone who asks, so it is an
  example only and must not be deployed.

**To look around first, open <http://localhost:3710> in a browser.** The example page lets you play four
people who use chat, drive, mail and tasks, and shows the HTTP requests of what they do. The steps below do the same
by hand.

## 2. Get a token

Your backend decides who the user is, which room they start in and what role they have there.
Here, Ada is a member of the room `acme`:

```sh
TOKEN=$(curl -fsS "http://localhost:3710/token?user=ada&room=acme&role=member")
```

The token lasts 15 minutes. If a later request returns `401`, run this step again to get a new one.

## 3. List the rooms

```sh
curl -fsS http://localhost:3700/v1/rooms -H "Authorization: Bearer $TOKEN" | jq
```

The list has one room, `acme`, of the type `space`. Nobody created it by hand: a token with a
`role` creates its space when it is first used.

## 4. Create a child room

```sh
SPACE=$(curl -fsS http://localhost:3700/v1/rooms -H "Authorization: Bearer $TOKEN" | jq -er '.items[0].id')

curl -fsS "http://localhost:3700/v1/rooms/$SPACE/children" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "General"}' | jq
```

Ada created the room, so her `role` in it is `admin`. It is now listed below the space:

```sh
curl -fsS "http://localhost:3700/v1/rooms/$SPACE/children" -H "Authorization: Bearer $TOKEN" |
  jq -e '.items[] | select(.name == "General")'
```

## 5. Clean up

```sh
docker compose -f examples/compose.yaml down --volumes
```

Next, [send messages](chat.md), [share files](drive.md), [read mail](mail.md), [create tasks](tasks.md) or connect [your own backend](integration.md).
