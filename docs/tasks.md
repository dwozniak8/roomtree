# Tasks

The `tasks` service adds a list of things to do to your rooms. A chat message, an email or a file can be
attached to a task, so that people find it again when they do the work. This page turns a message into a
task on your computer, then explains what your application has to know.

You need Git, Docker with Compose v2, `curl` and `jq`, and a clone of the repository. The ports 3700 to
3704 and 3710 must be free. CI runs the `sh` blocks on this page, in order.

## Try it

### 1. Start the example

```sh
docker compose -f examples/compose.yaml up --build --wait
```

Tasks listens on `http://localhost:3704`. Like every Roomtree service, it also has the common routes for
rooms and members.

### 2. Prepare a message

Ada and Ben are members of the space `acme`. Ada writes something in chat that Ben has to do:

```sh
CHAT=http://localhost:3701
TASKS=http://localhost:3704
ADA=$(curl -fsS "http://localhost:3710/token?user=ada&room=acme&role=member")
BEN=$(curl -fsS "http://localhost:3710/token?user=ben&room=acme&role=member")

# Ben exists in Roomtree from his first request.
curl -fsS "$TASKS/v1/me" -H "Authorization: Bearer $BEN" | jq

SPACE=$(curl -fsS "$CHAT/v1/me" -H "Authorization: Bearer $ADA" | jq -er .room.id)
ROOM=$(curl -fsS "$CHAT/v1/rooms/$SPACE/children" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"name": "Orders"}' | jq -er .id)

MESSAGE=$(curl -fsS "$CHAT/v1/rooms/$ROOM/messages" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"text": "Nora asks for a new invoice, with her new address"}' | jq -er .id)
```

### 3. Turn it into a task

Ada attaches the message and assigns the task to Ben. The task has only a reference to the message:

```sh
TASK=$(curl -fsS "$TASKS/v1/rooms/$ROOM/tasks" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d "{
    \"title\": \"Send Nora a new invoice\",
    \"assigneeId\": \"ben\",
    \"attachments\": [{\"type\": \"chat.message\", \"id\": \"$MESSAGE\"}],
    \"clientId\": \"ada-1\"
  }" | jq -er .id)
```

### 4. Find the task and open the message

Ben asks for his own list, from all rooms:

```sh
curl -fsS "$TASKS/v1/tasks?assigneeId=me&state=todo" -H "Authorization: Bearer $BEN" |
  jq -e --arg task "$TASK" '.items[] | select(.id == $task)'
```

His page takes the references from the task, and loads the messages from chat, as Ben:

```sh
IDS=$(curl -fsS "$TASKS/v1/tasks/$TASK" -H "Authorization: Bearer $BEN" |
  jq -er '[.attachments[] | select(.type == "chat.message") | .id] | join(",")')

curl -fsS "$CHAT/v1/messages?ids=$IDS" -H "Authorization: Bearer $BEN" |
  jq -e '.items[] | select(.text | startswith("Nora asks"))'
```

### 5. Finish it

```sh
curl -fsS -X PATCH "$TASKS/v1/tasks/$TASK" \
  -H "Authorization: Bearer $BEN" \
  -H "Content-Type: application/json" \
  -d '{"state": "done"}' | jq -e '.doneBy == "ben"'
```

Next to the message in chat, Ada's page can show that somebody has done it:

```sh
curl -fsS "$TASKS/v1/tasks?attachment=chat.message:$MESSAGE" -H "Authorization: Bearer $ADA" |
  jq -e '.items | length == 1 and .[0].state == "done"'
```

### 6. Clean up

```sh
docker compose -f examples/compose.yaml down --volumes
```

## Tasks

The [OpenAPI document](api/tasks.yaml) describes every route and field.

| You want to                     | Do this                                                   | Who                                      |
| ------------------------------- | --------------------------------------------------------- | ---------------------------------------- |
| list the tasks of a room        | `GET /v1/rooms/{id}/tasks`                                | `viewer`                                 |
| list tasks from all rooms       | `GET /v1/tasks`                                           | a user, for the rooms that they can read |
| load up to 100 by ID            | `GET /v1/tasks?ids=a,b,c`                                 | `viewer`                                 |
| load one                        | `GET /v1/tasks/{id}`                                      | `viewer`                                 |
| create a task                   | `POST /v1/rooms/{id}/tasks`                               | `member`                                 |
| change, assign or finish a task | `PATCH /v1/tasks/{id}`                                    | `member`                                 |
| delete a task for good          | `DELETE /v1/tasks/{id}`                                   | its author as a `member`, or an `admin`  |
| attach a thing                  | `POST /v1/tasks/{id}/attachments`                         | `member`                                 |
| detach it                       | `DELETE /v1/tasks/{id}/attachments/{type}/{attachmentId}` | `member`                                 |

Your backend can do all of this with the [server key](integration.md#server-key-optional), except for the
list from all rooms, which belongs to a person.

- **A task belongs to one room,** and everyone who can read the room can read it. For a private list, use a
  private room.
- **`title`** has 1 to 500 characters and **`description`** up to 10,000. Both are plain text, which Roomtree
  stores as it is. Escape them when you display them, or a task can run scripts in your page.
- **`state`** is `todo` or `done`. `doneAt` and `doneBy` say when and by whom a task was finished.
- **`metadata`** is a JSON object of your own, up to 16 KB, for example for a due date. Any member can put
  anything in it, so do not trust it.
- **`clientId`** makes it safe to create a task again after a lost connection. Create a new ID for each task,
  and use the same one when you repeat the request. You get the first task back.
- **`PATCH` changes only the fields that you send.** Send only what the person has changed, so that two people
  do not undo each other's work. `metadata` is one field: the new object replaces the old one. Repeating a
  request changes nothing.

There are no due dates, reminders or notifications yet. Ask for the list again every few seconds while it is
on the screen.

## Assign a person

`assigneeId` is one person, or `null`. They must be at least a `member` of the room, otherwise the answer is
[`invalid_assignee`](errors.md#invalid_assignee). Offer the people from `GET /v1/rooms/{id}/members` whose
`role` is not `viewer`.

A person who loses access to the room stays assigned, but no longer sees the task. The list of members shows
who still has access. When a person is deleted, nobody is assigned any more.

## Lists

Both lists have the same parameters, and you can combine them:

- `state=todo` or `state=done`. Lists are ordered by creation, newest first. Only `state=done` is ordered by
  the time of finishing, the last one first.
- `assigneeId`, where `me` is the owner of the token. `GET /v1/tasks?assigneeId=me&state=todo` is a person's
  own list.
- `attachment`, see [below](#show-that-something-has-a-task).
- `limit` and `cursor`. Pass `nextCursor` as `cursor` to get the next page, with the same other parameters.
  A page of long tasks has [fewer than `limit`](integration.md#conventions).
  A task that is created or finished while you read the pages is above them: ask for the first page again.

## Attach messages, emails and files

An attachment is a reference with a `type` and an `id`:

| Thing          | `type`         | `id`                                                   | Load it with                       |
| -------------- | -------------- | ------------------------------------------------------ | ---------------------------------- |
| a chat message | `chat.message` | its `id`                                               | `GET /v1/messages?ids=…` of `chat` |
| an email       | `mail.message` | its `reference`, [not its `id`](mail.md#read-messages) | `GET /v1/messages?ids=…` of `mail` |
| a file         | `drive.file`   | its `id`                                               | `GET /v1/files?ids=…` of `drive`   |
| another task   | `tasks.task`   | its `id`                                               | `GET /v1/tasks?ids=…`              |
| your own thing | `acme.order`   | 1 to 255 characters                                    | your own backend                   |

- **To show a task,** group its attachments by `type`, and load each group with one request to its service,
  with the token of the reader.
- **Show what the service leaves out as unavailable.** The thing was deleted, or this person has no access to
  it. The service does not say which. An unknown `type` is an unsupported attachment.
- **Ask only for IDs that can be right.** Every member can attach any text as an ID. In a list for `ids=`,
  one with a comma counts as several, and too many make the request fail for all others. So show a thing as
  unavailable without asking when its ID has the wrong format: a UUID for messages, files and tasks, and only
  letters, digits, `-` and `_` for emails.
- **Tasks checks only the format.** It does not know whether the thing exists, and an attachment gives nobody
  access. Everyone who can read the task can see the ID, which for an email contains its `Message-ID`.
- **A private email stays private.** When someone attaches an email from their own mailbox, the others see that
  something is attached, but not what. Tell people so next to your button. To share the content, they can
  write it in the description, or [save an attachment to a room](mail.md#files-from-drive).
- A task has [at most 100 attachments](errors.md#too_many_attachments). Add and remove them one at a time, so
  that two people who do it at once lose nothing. Doing it twice changes nothing.
- In the path that detaches a thing, encode its ID, for example with `encodeURIComponent`. The SDK does this.
  An address cannot contain the IDs `.` and `..`, so they are refused.
- Deleting a message or a file leaves its reference in the task.

### Show that something has a task

`GET /v1/tasks?attachment=chat.message:01a2…` returns the tasks to which a message is attached. Repeat the
parameter for up to 100 things, to ask for all messages on the screen at once. The references of emails can be
long: ask for fewer if they do not fit into an address of 16 KB. Follow `nextCursor` here too, or some
messages look as if they had no task.

## Run it

[The README of the service](../apps/tasks/README.md) describes its image, its own database and the migration.
It needs no other service, and no variables beyond [the common ones](integration.md#configure-the-services).
