# Chat

The `chat` service adds messages to your rooms: history, threads, mentions and unread counts. This
page has two people talk on your computer, then explains what your application has to know.

You need Git, Docker with Compose v2, `curl` and `jq`, and a clone of the repository. The ports 3700,
3701, 3702 and 3710 must be free. CI runs the `sh` blocks on this page, in order.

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

### 6. Clean up

```sh
docker compose -f examples/compose.yaml down --volumes
```

## Messages

The [OpenAPI document](api/chat.yaml) describes every route and field.

| You want to                 | Do this                         | Who                                     |
| --------------------------- | ------------------------------- | --------------------------------------- |
| read the history or changes | `GET /v1/rooms/{id}/messages`   | `viewer`                                |
| send a message              | `POST /v1/rooms/{id}/messages`  | `member`                                |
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
  data. Any author can put anything in it, so do not trust it. With `metadata`, `text` can be empty.
- **`clientId`** makes it safe to send again after a lost connection. Create a new ID for each
  message, and use the same one when you repeat the request. You get the first message back.
- **`authorId`** is an ID without a profile. Take names from `GET /v1/rooms/{id}/members`, and show
  a fallback for people who are not listed there: they lost access or were deleted, but their
  messages stay.

With the server key, `authorId` names the user who wrote the message. Without it, the result is a
system message, whose `authorId` is `null`.

A deleted message stays in the list with `deletedAt` and without content. The content is erased from
the database, but your backups can still contain it.

A thread is a room of the type `thread` below the message's room, and it has messages like any other
room. Its ID is the `threadId` of the message.

## Load the history and stay up to date

Every change in a room takes the next number: a new message, an edit, a deletion or a thread. The
`number` of a message is its place in the history and never changes. Its `changeNumber` is the number
of its latest change.

1. `GET /v1/rooms/{id}/messages` returns the newest messages first. Pass `nextCursor` as `cursor` to
   get older ones.
2. Remember `lastNumber` from the first page.
3. Later, ask for `?changedAfter=` with that number. You get every message that was sent, edited or
   deleted since, in its current state. While `nextCursor` is not `null`, repeat the request with it
   as `changedAfter`.
4. Then remember the `lastNumber` of the first of these responses.

There is no live connection yet. Until then, ask for changes every few seconds in the room that is on
the screen.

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
