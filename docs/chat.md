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

### 7. Clean up

```sh
rm budget.txt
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
