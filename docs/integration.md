# Integration guide

Roomtree has no login and no user interface. Your backend signs a token for each user, and your
frontend sends it to the Roomtree services. That is all a basic integration needs.

If you have not run Roomtree yet, begin with [Getting started](getting-started.md).

## 1. Sign user tokens

A user token is a JWT signed with your private key. Roomtree only needs the public key.

```js
import { SignJWT } from 'jose';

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

- Sign with RS256, ES256 or EdDSA. Roomtree refuses HS256.
- Keep tokens short-lived. We recommend 15 minutes.
- Your server clocks may differ from ours by up to 30 seconds.

### Publish your public key

Serve your public keys as a JWKS and set `JWT_JWKS_URL` to its address. Give every key a `kid`, and
put the same `kid` in the header of the tokens it signs. Roomtree fetches the keys again when it
sees a new `kid`, at most once every 30 seconds, so you can replace a key without restarting
anything:

1. Add the new key to the JWKS, next to the old one.
2. Wait 30 seconds, then sign new tokens with the new key.
3. Remove the old key after the last token it signed has expired.

If you have a single key that rarely changes, set `JWT_PUBLIC_KEY` to its PEM text instead.

[The example backend](../examples/backend/server.js) signs tokens and serves its JWKS in one file.

## 2. Understand what a token grants

`roomId` limits the token to one space. Rooms in other spaces look as if they did not exist, even
if the user belongs to them.

`role` is what gives access:

- **With `role`**, the token adds the user to the `roomId` room, or changes their role there. If no
  such room exists, it creates a space.
- **Without `role`**, the token changes no access. The user has the access they already had, and an
  unknown room gives [`token_room_not_found`](errors.md#token_room_not_found).

The latest change wins. A token with `role` replaces a role set in your application if the token
was issued later. If you want people to manage roles in the application, send `role` only when you
add someone.

## 3. Call the API from your frontend

Allow your frontend's origin with `CORS_ORIGINS`, then use the [SDK](../packages/sdk/README.md) or
any HTTP client. The [OpenAPI document](api/dashboard.yaml) describes every `/v1` route.

- Lists return `items` and `nextCursor`. Pass `nextCursor` as `cursor` to get the next page.
- Accept fields you do not know. Responses can gain new ones in a minor version.
- Send `Content-Type: application/json` only with a body. A `DELETE` with this header and no body
  gives [`bad_request`](errors.md#bad_request).
- Handle errors by their `code`. The [error reference](errors.md) lists all of them.

## Rooms and permissions

Rooms form a tree. The top room is a `space`; below it, `room` and `thread` can be nested freely
and differ only in what they mean to you.

| Role     | Can                                                   |
| -------- | ----------------------------------------------------- |
| `viewer` | read                                                  |
| `member` | also create content and child rooms                   |
| `admin`  | also manage members and settings, and delete the room |

- A role applies to the room and to everything below it. The highest role counts.
- A private room stops this. Only its own members see it, not even the admins above it.
- A user who creates a child room becomes its admin. In a space that a token creates, the user has
  the role from the token.
- An admin can add only people who already have access to some room in the space. Others need a
  token with `role`, or the server key.
- Deleting a room permanently deletes everything below it. Only the server key can delete a space.

Store your own data, such as a color or an icon, in `metadata`: a JSON object of up to 16 KB that
Roomtree does not read.

## Server key (optional)

You need it only when no user is present: to remove access at once, to delete a user or a space, or
to add people before their first visit. Create a key and its hash:

```sh
KEY=$(openssl rand -hex 32)
HASH=$(printf %s "$KEY" | openssl dgst -sha256 -r | cut -d ' ' -f 1)
```

Set `SERVER_KEY_HASHES` to the hash. Keep the key in your backend and send it in the
`X-Roomtree-Key` header:

```console
curl https://chat.example.com/v1/spaces -H "X-Roomtree-Key: $KEY" \
  -H "Content-Type: application/json" -d '{"name": "Acme", "externalId": "acme"}'
```

The key gives full access to every space, so never send it to a browser. To replace it, set both
hashes, separated by a comma, switch your backend to the new key, and remove the old hash.

### Remove someone's access

| You want to                     | Do this                                                           | Takes effect          |
| ------------------------------- | ----------------------------------------------------------------- | --------------------- |
| end access without a server key | stop issuing tokens for the user                                  | when the last expires |
| remove a person from a room     | `DELETE /v1/rooms/{id}/members/{userId}`                          | next request          |
| block a person everywhere       | `PUT /v1/users/{userId}` with their `name` and `"disabled": true` | next request          |
| erase a person's profile        | `DELETE /v1/users/{userId}`                                       | next request          |

Removing a person takes away only the role given in that room, not one inherited from above. The
`PUT` request replaces the profile: an `email` or `avatarUrl` that you leave out is cleared.

After you remove a person from a room, stop sending `role` for that room in their new tokens. A
later token with `role` adds them again. A blocked or erased person stays out whatever their token
says, until your backend restores them with `PUT /v1/users/{userId}`.

## Run it in production

[The Compose example](../examples/compose.yaml) shows the whole setup. In your own installation:

- Run `roomtree-core-migrate` once per deployment, before the services start. A service refuses to
  start when migrations are missing.
- Put a reverse proxy in front of the services for TLS and rate limits.
- Check `/health/live` to restart a service and `/health/ready` to send it traffic.
- You can run several replicas of a service. They keep no state in memory that matters.
- Back up the `core` database. It holds the users, rooms and roles.

The [configuration table](superpowers/specs/2026-12-23-roomtree-foundation-design.md#12-configuration)
lists every variable.
