# Integration guide

Roomtree has no login and no user interface. It runs as one or more services, such as `dashboard`.
Your backend signs a token for each user, and your frontend sends it to the services. That is all a
basic integration needs.

If you have not run Roomtree yet, begin with [Getting started](getting-started.md).

## Configure the services

Set these environment variables on every Roomtree service. `PUBLIC_URL` and `PORT` describe each
service itself. Use the same database, issuer, keys and server key hashes on all of them.

| Variable                 | Required              | Meaning                                                                                      |
| ------------------------ | --------------------- | -------------------------------------------------------------------------------------------- |
| `CORE_DATABASE_URL`      | yes                   | `postgres://` URL of the `core` database, which all services share                           |
| `DATABASE_URL`           | with its own database | `postgres://` URL of the service's own database; all but `dashboard` need one                |
| `PUBLIC_URL`             | yes                   | `http(s)` address of this service, published in the service directory                        |
| `JWT_ISSUER`             | yes                   | the expected `iss` of user tokens                                                            |
| `JWT_JWKS_URL`           | one of both           | address of your public keys, see [Publish your public key](#publish-your-public-key)         |
| `JWT_PUBLIC_KEY`         | one of both           | a single public key as PEM text; set this or `JWT_JWKS_URL`, not both                        |
| `SERVER_KEY_HASHES`      | no                    | comma-separated hashes of [server keys](#server-key-optional); without them none is accepted |
| `CORS_ORIGINS`           | no                    | comma-separated origins of your frontend, such as `https://app.example.com`; none by default |
| `JWKS_MAX_STALE_SECONDS` | no                    | how long fetched keys are used while your JWKS cannot be reached; 3600, at least 60          |
| `PORT`                   | no                    | 3000 by default                                                                              |
| `LOG_LEVEL`              | no                    | `fatal`, `error`, `warn`, `info` (default), `debug`, `trace` or `silent`                     |

`drive` has [variables of its own](../apps/drive/README.md#variables), for the storage and its limits, and so
has [`mail`](mail.md#connect-your-mail-server), for the mail server.

A service reads them only when it starts. With an invalid value it does not start, and it lists the
problems.

## Rooms and permissions

Rooms form a tree. The top room of a tree is a `space`; below it, `room` and `thread` can be nested
freely and differ only in what they mean to you.

| Role     | Can                                                   |
| -------- | ----------------------------------------------------- |
| `viewer` | read                                                  |
| `member` | also create content and child rooms                   |
| `admin`  | also manage members and settings, and delete the room |

- A role applies to the room and to everything below it. The highest role counts.
- A private room stops this. Of the users, only its own members see it, not even the admins above
  it.
- A user who creates a child room becomes its admin. In a space that a token creates, the user has
  the role from the token.
- An admin can add only people who already have access to some room in the space. Others need a
  token with `role`, or the [server key](#server-key-optional), a secret of your backend.
- Deleting a room permanently deletes everything below it. Only the server key can delete a space.

Store your own data, such as a color or an icon, in `metadata`: a JSON object of up to 16 KB that
Roomtree does not read.

## Sign user tokens

A user token is a JWT, a signed JSON document whose fields are called claims. You sign it with your
private key; Roomtree only needs the public key. Create a key pair once, and keep `private.pem`
secret:

```console
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out private.pem
openssl pkey -in private.pem -pubout -out public.pem
```

Sign a token in your backend:

```js
import { readFile } from 'node:fs/promises';
import { importPKCS8, SignJWT } from 'jose';

const privateKey = await importPKCS8(await readFile('private.pem', 'utf8'), 'ES256');

const token = await new SignJWT({ name: 'Ada', roomId: 'acme', role: 'member' })
  .setProtectedHeader({ alg: 'ES256', kid: 'key-1' })
  .setIssuer('https://app.example.com')
  .setAudience('roomtree')
  .setSubject('user-1')
  .setIssuedAt()
  .setExpirationTime('15m')
  .sign(privateKey);
```

| Claim                | Required | Meaning                                                          |
| -------------------- | -------- | ---------------------------------------------------------------- |
| `iss`                | yes      | the same value as `JWT_ISSUER`                                   |
| `aud`                | yes      | `roomtree`                                                       |
| `sub`                | yes      | the user's ID in your system                                     |
| `name`               | yes      | display name                                                     |
| `roomId`             | yes      | the starting room: your own ID, or an ID assigned by Roomtree    |
| `iat`, `exp`         | yes      | when the token was issued and when it expires                    |
| `role`               | no       | `viewer`, `member` or `admin` in the `roomId` room               |
| `roomName`           | no       | name of the space, if this token creates it; `roomId` by default |
| `email`, `avatarUrl` | no       | profile                                                          |

- Sign with RS256 (RSA key of at least 2048 bits), ES256 (P-256) or EdDSA (Ed25519). Roomtree
  refuses HS256.
- Keep tokens short-lived. We recommend 15 minutes.
- The clocks of your backend and of the Roomtree services may differ by up to 30 seconds.

### Publish your public key

Serve your public keys as a JWKS, a JSON list of public keys, and set `JWT_JWKS_URL` to its
address. Give every key a `kid`, a name for the key, and put the same `kid` in the header of the
tokens it signs. [The example backend](../examples/backend/server.js#L14-L17) shows how to build a
JWKS.

If you have a single key that rarely changes, set `JWT_PUBLIC_KEY` to the text of `public.pem`
instead.

### Replace a key

With a JWKS, you can replace a key without restarting anything. Roomtree fetches the keys again
when it sees a new `kid`, at most once every 30 seconds.

1. Add the new key to the JWKS, next to the old one.
2. Wait 30 seconds, then sign new tokens with the new key.
3. Remove the old key after the last token it signed has expired.

With `JWT_PUBLIC_KEY`, change the variable and the signing key together, and restart every service.
Tokens signed with the old key are refused at once.

### If a private key leaks

Do not follow the steps above: they keep the leaked key valid.

1. Create a new key pair with a new `kid`.
2. Publish **only** the new public key: remove the old one from the JWKS, or replace
   `JWT_PUBLIC_KEY`.
3. Sign with the new key. After the next step, tokens signed with the old one are refused, so users
   need new tokens.
4. Restart every service and replica. Without a restart, a service keeps using the keys it has
   fetched: it refreshes them about every 10 minutes, and keeps them for up to
   `JWKS_MAX_STALE_SECONDS` if fetching fails.
5. Review who is a member of which room, and which spaces exist. Roles that forged tokens gave
   remain, and their holder may also have changed or deleted data.

## What a token grants

`roomId` limits the token to one space. Rooms in other spaces look as if they did not exist, even
if the user belongs to them.

`role` is what gives access:

- **With `role`**, the token adds the user to the `roomId` room, or changes their role there. If no
  such room exists, it creates a space.
- **Without `role`**, the token changes no access. The user has the access they already had, and an
  unknown room gives [`token_room_not_found`](errors.md#token_room_not_found).

**Your backend must decide `sub`, `roomId` and `role` itself, and never copy them from the
browser.** A token with `role` gives that role in any existing room, private rooms too. An unknown
`roomId` creates a new space, so a typing mistake does as well.

The latest change wins. A token with `role` replaces a role set in your application, or restores a
removed one, if the token was issued later. If you want people to manage roles in the application,
send `role` only when you add someone.

## Call the API from your frontend

### Give your frontend a token

1. Add an endpoint to your backend, behind your own login. It signs a token for the signed-in user
   and returns it. (The `/token` route of the example backend has no login; do not copy that.)
2. In your frontend, keep the token and get a new one shortly before it expires.
3. Send it to a Roomtree service in the `Authorization` header:

```console
curl https://chat.example.com/v1/me -H "Authorization: Bearer $TOKEN"
```

Set `CORS_ORIGINS` to your frontend's origin, so that the browser allows these requests. Then use
the [SDK](../packages/sdk/README.md) or any HTTP client. The OpenAPI documents of
[`dashboard`](api/dashboard.yaml), [`chat`](api/chat.yaml), [`drive`](api/drive.yaml),
[`mail`](api/mail.yaml) and [`tasks`](api/tasks.yaml) describe every `/v1` route, and the SDK covers all of them. It is not on npm yet: its
[README](../packages/sdk/README.md#install) says how to build it from this repository.

### Find room IDs

The `roomId` claim can be your own ID, but `{id}` in a path accepts only the ID that Roomtree
assigned: `/v1/rooms/acme` gives [`room_not_found`](errors.md#room_not_found). Get the ID from:

- `GET /v1/me`: `room.id` is the starting room. `room` is `null` if the user has no access to it.
- `GET /v1/rooms`: the topmost rooms that the user can access.
- `GET /v1/rooms/{id}/children`: the rooms below one.
- `GET /v1/spaces?externalId=acme`, with the server key: the space with your ID.

### Conventions

- Lists return `items` and `nextCursor`, 50 items by default and at most 200 (`limit`). Pass
  `nextCursor` as `cursor` to get the next page. It is `null` on the last page. Only this tells you that
  nothing follows: a page of messages or tasks ends at about 1 MB, so it can have fewer items than `limit`.
- Each person can load three lists of messages or tasks at once, and the server key 20. More requests
  wait for up to 5 seconds, and then get [`service_unavailable`](errors.md#service_unavailable). Up to 200
  requests with the server key can wait. A client that has not read such a list after 30 seconds is
  disconnected, and can ask for fewer items.
- Messages or tasks by ID that are larger than 1 MB together have to be read within 10 seconds. Ask for
  fewer IDs if your users have slow connections.
- Accept fields you do not know. Responses can gain new ones in a minor version.
- Send `Content-Type: application/json` only with a body. A `DELETE` with this header and no body
  gives [`bad_request`](errors.md#bad_request).
- Handle errors by their `code`. The [error reference](errors.md) lists all of them.

## Server key (optional)

The server key lets your backend act without a user: to [assign mailboxes](mail.md#mailboxes), to delete a user or a space, to add people
before their first visit, or to remove access when no admin is there. Create a key and its hash:

```sh
KEY=$(openssl rand -hex 32)
HASH=$(printf %s "$KEY" | openssl dgst -sha256 -r | cut -d ' ' -f 1)
echo "Server key, for your backend: $KEY"
echo "Hash, for SERVER_KEY_HASHES: $HASH"
```

Set `SERVER_KEY_HASHES` to the hash and restart the services. With Compose, run `up -d` again
instead, now and after every later change: `restart` does not apply a changed variable. Keep the key
in your backend and send it in the `X-Roomtree-Key` header:

```console
curl https://chat.example.com/v1/spaces -H "X-Roomtree-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"name": "Acme", "externalId": "acme"}'
```

The key gives full access to every space, so never send it to a browser.

### Replace the server key

1. Create a new key and hash.
2. Set `SERVER_KEY_HASHES` to both hashes, separated by a comma. Restart every service and replica.
3. Switch your backend to the new key.
4. Remove the old hash. Restart every service and replica again.

If a key leaks, do not keep both: replace its hash with the new one at once, restart every service
and replica, and then switch your backend.

### Add someone before their first visit

With the server key, this takes two requests:

1. `PUT /v1/users/{userId}` with their `name`. Read the warning below if they may exist already.
2. `PUT /v1/rooms/{id}/members/{userId}` with their `role`.

`{userId}` is the `sub` of their tokens, URL-encoded.

### Remove someone's access

| You want to                     | Do this                                                           | Takes effect          |
| ------------------------------- | ----------------------------------------------------------------- | --------------------- |
| end access without a server key | stop issuing tokens for the user                                  | when the last expires |
| remove a role in one room       | `DELETE /v1/rooms/{id}/members/{userId}`                          | next request          |
| shut a person out completely    | `PUT /v1/users/{userId}` with their `name` and `"disabled": true` | next request          |
| erase a person's profile        | `DELETE /v1/users/{userId}`                                       | next request          |

An admin of the room can also send the first `DELETE` with their own user token.

**Removing a role in a room does not remove the person from the rooms below it.** They keep their
own roles there, including `admin` in every child room they created. Remove each of those too: with
the server key, which also sees private rooms, list the rooms below with
`GET /v1/rooms/{id}/children`, level by level, and look for the person with a `directRole` in
`GET /v1/rooms/{id}/members`. A role that they inherit from above stays as well. To shut someone
out, block them instead.

After you remove a role, stop sending `role` for that room in their new tokens. A later token with
`role` adds them again.

A blocked or erased person stays out whatever their token says. To let a blocked person in again,
send `PUT /v1/users/{userId}` with their profile and `"disabled": false`. For an erased person, send
their profile.

> **Warning:** every `PUT /v1/users/{userId}` restores an erased person. If your backend syncs
> profiles with this route, skip erased people. An `email` or `avatarUrl` that you leave out is
> cleared. A block stays until you send `"disabled": false`.

A restored person who was erased has no roles. They need a new token with `role`, or to be added
again.

## Run it in production

[The Compose example](../examples/compose.yaml) shows the whole setup. In your own installation:

- Run `roomtree-core-migrate` once per deployment, before the services start. It is in the service
  image and needs `CORE_DATABASE_URL`: see [how to run it](../apps/dashboard/README.md#container).
  A service with its own database has a second command, such as `roomtree-chat-migrate`, which needs
  `DATABASE_URL`. A service refuses to start when migrations are missing.
- Put a reverse proxy in front of the services for TLS and rate limits. `drive` needs
  [a host name of its own and a few settings](drive.md#run-it).
- Check `/health/live` to restart a service and `/health/ready` to send it traffic.
- You can run several replicas of a service. They keep no state in memory that matters.
- Back up the `core` database, which holds the users, rooms and roles, and the database of each
  service. For `drive`, back up [the storage too, after the database](../apps/drive/README.md#backups).
  For `mail`, keep [its encryption key](mail.md#replace-the-encryption-key) apart from the backups.
