# Chat

The `chat` service adds messages to your rooms: history, threads, mentions, attachments and unread counts. This
page has two people talk on your computer, then explains what your application has to know.

You need Git, Docker with Compose v2, `curl` and `jq`, and a clone of the repository. The ports 3700
to 3704 and 3710 must be free. CI runs the `sh` blocks on this page, in order.

## Try it

### 1. Start the example

```sh
docker compose -f examples/compose.yaml up --build --wait
```

Chat listens on `http://localhost:3701`. Like every Roomtree service, it also has the common routes
for rooms and members.

### 2. Prepare a room

Ada and Ben are members of the space `acme`. Ada creates a room in it, and Ben can use it too,
because roles are inherited:

```sh
CHAT=http://localhost:3701
ADA=$(curl -fsS "http://localhost:3710/token?user=ada&room=acme&role=member")
BEN=$(curl -fsS "http://localhost:3710/token?user=ben&room=acme&role=member")

# Ben exists in Roomtree from his first request.
curl -fsS "$CHAT/v1/me" -H "Authorization: Bearer $BEN" | jq

SPACE=$(curl -fsS "$CHAT/v1/me" -H "Authorization: Bearer $ADA" | jq -er .room.id)
ROOM=$(curl -fsS "$CHAT/v1/rooms/$SPACE/children" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"name": "General"}' | jq -er .id)
```

### 3. Send a message

Ada mentions Ben:

```sh
curl -fsS "$CHAT/v1/rooms/$ROOM/messages" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"text": "Hello @Ben", "mentions": ["ben"], "clientId": "ada-1"}' | jq
```

### 4. See what is unread

Ben has one unread message, and it mentions him:

```sh
curl -fsS "$CHAT/v1/unread" -H "Authorization: Bearer $BEN" |
  jq -e --arg room "$ROOM" '.items[] | select(.roomId == $room and .mentionCount == 1)'
```

### 5. Read and answer

```sh
LAST=$(curl -fsS "$CHAT/v1/rooms/$ROOM/messages" -H "Authorization: Bearer $BEN" | jq -er .lastNumber)

curl -fsS -X PUT "$CHAT/v1/rooms/$ROOM/read" \
  -H "Authorization: Bearer $BEN" \
  -H "Content-Type: application/json" \
  -d "{\"number\": $LAST}"

curl -fsS "$CHAT/v1/rooms/$ROOM/messages" \
  -H "Authorization: Bearer $BEN" \
  -H "Content-Type: application/json" \
  -d '{"text": "Hi Ada"}' | jq
```

Ada asks only for what changed since the number that Ben saw, and gets his answer:

```sh
curl -fsS "$CHAT/v1/rooms/$ROOM/messages?changedAfter=$LAST" -H "Authorization: Bearer $ADA" |
  jq -e '.items[] | select(.text == "Hi Ada")'
```

### 6. Attach a file

Chat stores no files. Ada uploads one to a private room of the [`drive` service](drive.md), and sends a
reference to it:

```sh
DRIVE=http://localhost:3702
echo "Budget: 100" > budget.txt

PRIVATE=$(curl -fsS "$DRIVE/v1/rooms/$SPACE/children" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"name": "Finance", "isPrivate": true}' | jq -er .id)
FILE=$(curl -fsS "$DRIVE/v1/rooms/$PRIVATE/files" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d "{\"name\": \"budget.txt\", \"size\": $(wc -c < budget.txt), \"contentType\": \"text/plain\"}" |
  jq -er .id)
curl -fsS -T budget.txt "$DRIVE/v1/files/$FILE/content" -H "Authorization: Bearer $ADA" | jq

MESSAGE=$(curl -fsS "$CHAT/v1/rooms/$ROOM/messages" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d "{\"attachments\": [{\"type\": \"drive.file\", \"id\": \"$FILE\"}]}" | jq -er .id)
```

Ben sees that something is attached. But the reference gives no access, so drive leaves the file out:

```sh
IDS=$(curl -fsS "$CHAT/v1/messages?ids=$MESSAGE" -H "Authorization: Bearer $BEN" |
  jq -er '[.items[].attachments[] | select(.type == "drive.file") | .id] | join(",")')

curl -fsS "$DRIVE/v1/files?ids=$IDS" -H "Authorization: Bearer $BEN" | jq -e '.items == []'
```

Ada lets him read the private room, and the same request returns the file:

```sh
curl -fsS -X PUT "$DRIVE/v1/rooms/$PRIVATE/members/ben" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"role": "viewer"}'

LINK=$(curl -fsS "$DRIVE/v1/files?ids=$IDS" -H "Authorization: Bearer $BEN" |
  jq -er '.items[0].links.download')
curl -fsS "$LINK" | diff - budget.txt
```

### 7. Receive messages live

Ben's side is a small program with the [SDK](../packages/sdk/README.md), which keeps a connection open. It
ends when Ada's next message arrives. The backend of the example has the SDK installed, so the program runs in
its container:

```sh
cat > live.mjs <<'EOF'
import { connectChat } from '@roomtree/sdk/chat';

const [token, roomId] = process.argv.slice(2);
const live = connectChat({
  baseUrl: 'http://chat:3000',
  token: () => token,
  onState: (state) => console.log(state),
  onUnread: (rooms) => console.log('unread rooms:', rooms.length),
});
live.openRoom(roomId, {
  onMessages(messages) {
    const latest = messages.at(-1)?.text;
    console.log('latest message:', latest);
    if (latest === 'Are you there?') process.exit();
  },
});
setTimeout(() => process.exit(1), 60_000);
EOF

docker compose -f examples/compose.yaml exec -T backend \
  node --input-type=module - "$BEN" "$ROOM" < live.mjs > live.log 2>&1 &
BEN_LIVE=$!
for _ in $(seq 100); do
  grep -q "latest message" live.log && break
  sleep 0.2
done
grep "latest message" live.log || (cat live.log; false)

curl -fsS "$CHAT/v1/rooms/$ROOM/messages" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"text": "Are you there?"}' | jq

wait "$BEN_LIVE" || (cat live.log; false)
cat live.log
```

[Live messages](#live-messages) explains how to use this in your frontend.

### 8. Clean up

```sh
rm budget.txt live.mjs live.log
docker compose -f examples/compose.yaml down --volumes
```

## Messages

The [OpenAPI document](api/chat.yaml) describes every route and field.

| You want to                 | Do this                         | Who                                     |
| --------------------------- | ------------------------------- | --------------------------------------- |
| read the history or changes | `GET /v1/rooms/{id}/messages`   | `viewer`                                |
| send a message              | `POST /v1/rooms/{id}/messages`  | `member`                                |
| load up to 100 by ID        | `GET /v1/messages?ids=a,b,c`    | `viewer`                                |
| edit a message              | `PATCH /v1/messages/{id}`       | its author, if still a `member`         |
| delete a message            | `DELETE /v1/messages/{id}`      | its author as a `member`, or an `admin` |
| open a thread               | `POST /v1/messages/{id}/thread` | `member`                                |

Your backend can do all of this with the [server key](integration.md#server-key-optional).

- **`text`** has up to 10,000 characters. Roomtree stores it as it is, without reading Markdown or
  removing HTML. Escape it when you display it, or a message can run scripts in your page.
- **`mentions`** is a list of up to 50 user IDs. Roomtree does not look for names in `text`. Everyone
  in the list must have access to the room, otherwise the answer is
  [`mention_without_access`](errors.md#mention_without_access).
- **`metadata`** is a JSON object of your own, up to 16 KB, for example for a card or a link to your
  data. Any author can put anything in it, so do not trust it.
- **`attachments`** is a list of up to 20 references to things in other services, see
  [Attachments](#attachments).
- With `metadata` or `attachments`, `text` can be empty.
- **`clientId`** makes it safe to send again after a lost connection. Create a new ID for each
  message, and use the same one when you repeat the request. You get the first message back.
- **`authorId`** is an ID without a profile. Take names from `GET /v1/rooms/{id}/members`, and show
  a fallback for people who are not listed there: they lost access or were deleted, but their
  messages stay.

With the server key, `authorId` names the user who wrote the message. Without it, the result is a
system message, whose `authorId` is `null`.

A deleted message stays in the list with `deletedAt` and without content. The content is erased from
the database, but your backups can still contain it.

`GET /v1/messages?ids=…` leaves out messages that are missing or not accessible, without saying which.
Use it to show messages that something else points to.

A thread is a room of the type `thread` below the message's room, and it has messages like any other
room. Its ID is the `threadId` of the message.

## Attachments

An attachment is a reference: the `type` names the service and the kind of thing, and the `id` is its ID
there.

```json
{ "text": "The plan", "attachments": [{ "type": "drive.file", "id": "019b…" }] }
```

- **To send a file,** upload it with [drive](drive.md#upload), usually to the room of the message. Then
  send the message with the ID of the file.
- **To show attachments,** collect the references of all messages on the screen and group them by `type`.
  Load each group with one request to its service, such as `GET /v1/files?ids=…` of drive, with the
  token of the reader.
- **Show what the service leaves out as unavailable.** The thing was deleted, or this person has no access
  to it. The service does not say which.
- **Ask only for IDs that can be right.** Every member can send any text as an ID. One with commas counts as
  several and can make the request fail for all files on the screen, so show a file whose ID is not a UUID
  as unavailable without asking.
- **Show an unknown `type` as an unsupported attachment.** A newer version of your frontend may have sent it.
- **Your own types** work too, such as `acme.invoice`: two parts of lowercase letters, digits and `-`, at
  most 100 characters. An `id` has up to 255 characters, and is not `.` or `..`.

**Chat checks only the format.** It does not know whether the type or the thing exists, and an attachment
gives nobody access. Everyone who can read the message can see the ID.

Messages and files live separately. Deleting a message erases its attachments, but the file stays in its
room. Deleting a file leaves the reference in the message. If your users expect both to disappear, delete
both. The `attachments` of a `PATCH` replace the stored list, and `[]` removes them all.

## Load the history and stay up to date

Every change in a room takes the next number: a new message, an edit, a deletion or a thread. The
`number` of a message is its place in the history and never changes. Its `changeNumber` is the number
of its latest change.

1. `GET /v1/rooms/{id}/messages` returns the newest messages first. Pass `nextCursor` as `cursor` to
   get older ones. A page of long messages has [fewer than `limit`](integration.md#conventions).
2. Remember `lastNumber` from the first page.
3. Later, ask for `?changedAfter=` with that number. You get every message that was sent, edited or
   deleted since, in its current state. While `nextCursor` is not `null`, repeat the request with it
   as `changedAfter`.
4. Then remember the `lastNumber` of the first of these responses.

You do not have to ask again and again: the live connection tells you about every change.

## Live messages

`connectChat` of the SDK keeps rooms and unread counts up to date, in browsers and in Node.js 24:

```ts
import { connectChat } from '@roomtree/sdk/chat';

const live = connectChat({
  baseUrl: 'https://chat.example.com',
  token: () => getRoomtreeToken(),
  onState: (state) => showConnection(state),
  onUnread: (rooms) => showUnread(rooms),
});

const room = live.openRoom(roomId, {
  onMessages: (messages) => showMessages(messages),
  onClosed: (code) => leaveRoom(code),
});
if (room.hasOlder) await room.loadOlder();
room.close();
```

- **One connection is enough** for a window: open every room on it that is on the screen. Unread counts
  arrive for all followed rooms, open or not.
- **`onMessages`** gets all loaded messages in their order, after every change. Deleted ones are among them,
  with `deletedAt`.
- **`onState`** gets `connected`, `disconnected` or `stopped`. After `disconnected`, the client connects again by
  itself, after random pauses of up to 30 seconds, and loads what it has missed. Show your users that they may not
  see the latest messages. After `stopped`, the service has refused the user, and the client does not try again.
- **`token`** is also called shortly before the token of the connection expires. When `onState` has the reason
  `invalid_token`, get a new one, because the cached one is not accepted any more. This happens when your server
  has a new key, and the client goes on by itself as soon as `token` returns one that is accepted.
- **When somebody else signs in,** call `live.close()` and connect again. If `token` returns the token of another
  person or space, the client sends nothing with it and is `stopped`, with the reason `different_identity`.
- **`onClosed`** with `room_not_found`: the room was deleted, or the person has lost access. Remove its messages from
  the screen. The next change in the room is what tells the service to look, so nothing says that access was lost
  while the room is quiet.
- Send, edit and mark as read with the usual routes. The result comes back over the connection, also to the
  person who did it.

### Without the SDK

The [AsyncAPI document](api/chat-live.yaml) describes every message of `GET /v1/live`, a WebSocket. A client
has to do this:

1. Send `{"type": "authenticate", "token": "…"}` within 10 seconds, and again with a newer token before the first one
   expires. The token is never part of the address, because addresses end up in logs.
2. Send `{"type": "open", "roomId": "…"}`. After `opened`, load the history with `GET /v1/rooms/{id}/messages`. Keep the
   `change` messages that arrive meanwhile.
3. Keep a message only if its `changeNumber` is higher than the one you have.
4. The `number` of the changes in a room rises by one. When a number is missing, or after `resync`, load the changes with
   `changedAfter` and the last number up to which you have everything.
5. When the connection ends, connect again after a random pause that grows, open the rooms and compare
   `lastNumber` with yours. Wait for a random time after `resync` too: every client gets it at the same moment.
   When `lastNumber` is lower than what you knew when you asked, the database was restored from a backup, and
   its numbers will be used again: drop everything of the room, send `open` again and load the newest page.
6. When a list answers [`service_unavailable`](errors.md#service_unavailable), try again. After a restart, many
   clients ask at once, and each of them gets its turn. Give up only after a `403` or `404` with a `code` of
   Roomtree. A proxy can answer `404` too while the service restarts.
7. Ignore messages with an unknown `type`.

| Close code | Reasons                                                                              | What to do                     |
| ---------- | ------------------------------------------------------------------------------------ | ------------------------------ |
| `1009`     | a message has more than 16 KB                                                        | correct the client             |
| `1012`     | `restarting`                                                                         | connect again                  |
| `1013`     | `service_unavailable`: something is not available, or there are too many connections | connect again                  |
| `4400`     | `validation_failed`                                                                  | correct the client             |
| `4401`     | `credentials_required`, `invalid_token`, `token_expired`                             | connect again with a new token |
| `4403`     | `user_disabled`, `user_deleted`, `token_room_not_found`, `different_identity`        | stop                           |
| `4408`     | `too_slow`: more than 1 MB is waiting for this client                                | connect again and catch up     |

### Limits

- A connection can have 50 rooms open. More are refused with [`too_many_open_rooms`](errors.md#too_many_open_rooms).
- A person can have 20 connections to one replica, and a replica accepts 10,000. Only connections whose token was
  accepted count, until they are closed completely.
- Up to 5,000 more can wait for their token to be checked, and 1,000 of them can have sent nothing yet. A client
  that is refused is cut off after one second if it does not close the connection itself.
- Unread counts of a busy room arrive about once per second.
- The service sends a ping every 30 seconds, and disconnects a client that does not answer.
- Access is checked again before every delivery. A person who is blocked gets no messages and no unread counts any
  more, and is disconnected with the next change in a room that they have open. Until then they can still receive
  `pong`, `resync` without a room, and `closed` or `resync` for a room that they had open. None of them says what
  happened in a room.

### Your proxy

The live connection needs three things from a proxy in front of chat:

- **It passes the headers `Upgrade` and `Connection` on.** Otherwise chat answers `404` at `/v1/live`, or `400`.
- **It keeps a connection that is quiet for 30 seconds.** Set its limit to 60 seconds or more.
- **It does not log the content of messages.** The first one has the token.

Caddy and Traefik do this without configuration. For nginx:

```nginx
location / {
    proxy_pass http://chat:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 120s;
}
```

`$connection_upgrade` comes from a `map` in the `http` block:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}
```

**Is chat open to the internet?** Then also limit the new connections of one address in the proxy, for example with
`limit_conn` and `limit_req` in nginx. Chat keeps places for connections without a token apart from those of your users,
but somebody who fills them on purpose keeps new users out.

Browsers must come from one of the `CORS_ORIGINS`, or they get [`origin_not_allowed`](errors.md#origin_not_allowed).

## Unread messages

`GET /v1/unread` lists the rooms that the user follows and that have something unread. Counting stops
at 100, so show 100 as "99+".

- People follow the rooms in which they have a role of their own, such as those they created. They
  also start following a room when they send a message or are mentioned there.
- They do not follow a room they can only see through a role higher in the tree. This way, a member
  of a large space does not get counts for every room in it.
- `PUT /v1/rooms/{id}/follow` starts following and `DELETE` stops. After stopping, only a mention
  starts it again.
- `PUT /v1/rooms/{id}/read` with a `number` marks everything up to it as read. Send the highest
  `number` that the user has seen. The position never moves back.
- Nobody else can see what a person has read.

These routes need a user token.

## Run it

[The README of the service](../apps/chat/README.md) describes its image, its own database and the
migration.
