# Attachments in chat (plan 3C)

**Spec:** [the drive design](../specs/2026-12-23-roomtree-drive-design.md), section 10, and [the chat design](../specs/2026-12-23-roomtree-chat-design.md), section 5. **Issue:** [#53](https://github.com/roomtree-dev/roomtree/issues/53).

This is a record of what was built and decided, not a list of steps.

| Plan | Delivers | State |
|---|---|---|
| 3A | [files in rooms](2026-12-23-roomtree-drive-files.md) | done |
| 3B | [folders, and uploading a whole directory](2026-12-24-roomtree-drive-folders.md) | done |
| **3C (this one)** | attachments in chat messages | done |

## What changed

- **`packages/service-kit`:** `attachments`, the format of the references, and `idsQuery`, for loading things by ID. Drive uses `idsQuery` too.
- **`apps/chat`:** `attachments` when a message is sent, edited, deleted and read, and `GET /v1/messages?ids=…`. A second migration adds the column.
- **`packages/core`:** `accessibleRooms` also answers for the server key, with one query. Drive asked once per room before.
- **`packages/sdk`:** `@roomtree/sdk/chat`, a typed client for the HTTP routes.
- **`apps/drive`, a fix found on the way:** replicas that start together with an empty storage. While one
  creates the bucket, Versity Gateway can answer `BucketAlreadyExists` to another, which then did not
  start. Drive now asks for the bucket again before it gives up.

## Decisions

- **The references are one JSON column of the message,** not a table. They are always read, replaced and erased together with it, and the order is kept. Finding the messages that point to a file would need an index later; the design does not ask for it.
- **A deleted message is in the answer to `ids` without its content,** as in the history and in `GET /v1/messages/{id}`. A frontend can then show "deleted" instead of "unavailable". It reveals nothing new: only readers of the room get it.
- **The answer has the order of `ids`,** and a repeated ID appears once, as in drive.
- **The same `id` with two types is two things.** Only an equal pair is a repetition.
- **Wrong attachments are `validation_failed`,** like every other wrong format. `empty_message` stays the answer to an edit that would leave nothing.
- **`null` is not accepted for `attachments`.** `[]` removes them, as for `mentions`.
- **Repeating a `clientId` returns the first message with its attachments,** even if the repeated request has others.
- **A deleted message never shows attachments,** whatever is stored. While chat is updated, an older replica can delete a message without knowing the column. Deleting the message again erases the rest.
- **The migration was added, not generated again.** Adding a column with a default is safe for a database that has messages already.

## Left for later

- Live delivery (plan 2B). Until then, clients ask for changes.
- An ID that contains a comma cannot be loaded with `?ids=`. The IDs of Roomtree are UUIDs, so this concerns only services of adopters.
