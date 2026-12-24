# Roomtree: Tasks Design (Stage 5)

Date: 2026-12-23
Status: approved

This document builds on the [foundation design](2026-12-23-roomtree-foundation-design.md). Identity, rooms, roles, errors, lists and deployment work as described there unless this document says otherwise. References to other services have the format of section 10 of the [drive design](2026-12-23-roomtree-drive-design.md).

## 1. Goal

Tasks adds a list of things to do to every room. A chat message, an email or a file can be attached to a task, so that people find it again when they do the work. As before, we ship no UI.

**Definition of done:** a developer from outside the team, using only the documentation, starts Docker Compose, creates a task from a chat message as one person, and assigns it to another. That person finds the task in their own list, opens the message from it and marks the task as done.

### Scope

- creating, changing, listing and deleting tasks in a room
- two states: to do and done
- assigning a task to one person, and a list of one's own tasks across rooms
- attaching messages, emails, files and things of the adopter to a task
- finding the tasks that a message, email or file is attached to

### Out of scope

- due dates and reminders
- other states, priorities, labels, subtasks and repeating tasks
- several people assigned to one task
- ordering tasks by hand
- comments and a history of changes
- live notifications

## 2. Decisions

| Topic | Decision |
|---|---|
| Owner of a task | one room; permissions come only from the room |
| States | `todo` and `done` |
| Assigned person | one or none, at least a `member` of the room |
| Attached things | the common `attachments` format; tasks calls no other service |
| Access to an attached thing | checked by the service that owns it; a task grants none |
| Deletion | permanent, as for rooms, messages and files |

## 3. Architecture

- `apps/tasks` depends on `service-kit` and `core`. It has its own database, set in `DATABASE_URL`.
- It needs no new dependency and no variables beyond those of the foundation.
- It works alone. Without chat, mail or drive it is a plain list of tasks.

## 4. Data model

| Table | Fields |
|---|---|
| `tasks` | `id` (UUID), `room_id`, `title`, `description`, `metadata`, `state`, `assignee_id`, `author_id`, `client_id`, `created_at`, `updated_at`, `done_at`, `done_by` |
| `attachments` | `task_id`, `room_id`, `type`, `id`, `added_by`, `added_at`; `task_id`, `type` and `id` are the primary key |

- `title` has 1 to 500 characters. `description` is optional plain text of up to 10,000 characters; the service does not interpret it.
- `metadata` is the adopter's JSON object, up to 16 KB, with the same rules as for rooms. An adopter can keep a due date there until there is a field for it.
- A task belongs to exactly one room, and its room never changes. So `attachments` can repeat it, and a search by thing touches no other room.
- The space is not stored: core knows which rooms a space has.
- `done_at` and `done_by` are set when the state changes to `done`, and cleared when it changes back.
- `author_id`, `added_by` and `done_by` are empty for what was done with the server key.

## 5. API

| Endpoint | Action | Who |
|---|---|---|
| `GET /v1/rooms/{id}/tasks` | tasks of the room, newest first | `viewer` |
| `POST /v1/rooms/{id}/tasks` | create: `title`, and optionally `description`, `assigneeId`, `attachments`, `metadata`, `clientId` | `member` |
| `GET /v1/tasks` | tasks from all rooms that the person can read | token only |
| `GET /v1/tasks?ids=…` | up to 100 tasks by ID; missing and inaccessible ones are left out | `viewer` |
| `GET /v1/tasks/{id}` | one task | `viewer` |
| `PATCH /v1/tasks/{id}` | change `title`, `description`, `state`, `assigneeId` or `metadata` | `member` |
| `DELETE /v1/tasks/{id}` | delete | its author, if still a `member`, or an `admin` |
| `POST /v1/tasks/{id}/attachments` | attach one thing: `type` and `id` | `member` |
| `DELETE /v1/tasks/{id}/attachments/{type}/{attachmentId}` | detach it | `member` |

- Both lists can be limited with `state`, `assigneeId` and `attachment`. `assigneeId=me` means the owner of the token, so `GET /v1/tasks?assigneeId=me&state=todo` is a person's own list.
- `state=done` lists the task that was finished last first.
- A page ends at about 1 MB, so it can have fewer tasks than `limit`. Only `nextCursor` says whether something follows.
- Each person loads at most three lists at once, and the server key 20 of the 60 that a replica allows. The same holds for the messages of chat. Section 10 says why.
- Without access to the room, the answer is `404 task_not_found`, the same as for a task that does not exist.
- Everyone who is a `member` can change every task of the room. A shared list is of little use if only its author can tick things off.
- `PATCH` changes only the fields it contains, so two people who change different fields do not undo each other's work. Repeating a request changes nothing: `done_at` stays as it was.
- `clientId` prevents creating a task twice, exactly as for chat messages.

### Assigned person

- The person must be at least a `member` of the room, or the answer is `422 invalid_assignee`. It does not say whether they exist.
- A person who loses access stays assigned until someone changes it, but no longer sees the task. The list of members tells the frontend who still has access.

## 6. Attaching messages, emails and files

```json
"attachments": [{ "type": "chat.message", "id": "01a2…" }, { "type": "mail.message", "id": "…" }]
```

- A task has at most 100 attachments. They are added and removed one at a time, so two people who do it at once lose nothing. Adding the same thing again changes nothing.
- The service checks only the format, as every service does. The IDs `.` and `..` are refused in all services, because an address cannot contain them, and so are IDs with broken Unicode.
- The frontend asks only for IDs that can be right. Anyone can attach any text, and one ID with commas would make the request for all others fail.
- To show a task, the frontend groups its attachments by type and loads each group from the service that owns it: `GET /v1/messages?ids=…` in chat, `GET /v1/files?ids=…` in drive, and the same in mail (section 7).
- What the owner leaves out is shown as unavailable: it was deleted, or this person may not see it.
- A task can itself be attached to something, with the type `tasks.task`.

**From the other side.** `GET /v1/tasks?attachment=chat.message:01a2…` returns the tasks that a message is attached to. A frontend can show next to a message that it already has a task. The parameter can be repeated up to 100 times, for all messages on the screen.

**A private email in a shared task.** Attaching an email from a personal mailbox to a task does not show it to the room. Others see the task and an unavailable attachment. This is intended: a click on "add to task" must not publish private correspondence. To share the content, a person uses a shared mailbox, writes it in the description, or saves an attachment to drive.

## 7. Changes in other services

- **Chat:** `GET /v1/messages?ids=…` is already part of plan 3C.
- **Mail:** a `messageId` changes when the message is moved to another folder, so it cannot be kept in a task. Messages get a second, permanent `reference`, and `GET /v1/messages?ids=…` finds them by it in any folder. This belongs to the mail design and to plan 4A.
- **`service-kit`:** nothing. The schema of one reference already exists for `attachments`.

## 8. Events and errors

| Event | Action |
|---|---|
| `room.deleted` | delete the room's tasks |
| `user.deleted` | clear `assignee_id` where it was that person; the tasks stay |

A deleted message, email or file leaves its reference in the task, as in chat.

| Code | Status |
|---|---|
| `task_not_found` | `404` |
| `invalid_assignee` | `422` |
| `too_many_attachments` | `422`, with the limit |

Logs contain no titles, descriptions, metadata or attachment IDs.

## 9. Deployment, documentation and SDK

- The image is `roomtree-tasks`, with `roomtree-tasks-migrate`, which runs once before the service starts.
- `docs/api/tasks.yaml` is generated and checked by CI, and listed in the API reference on the website.
- The SDK gets `@roomtree/sdk/tasks`.
- The integration guide gets a page about tasks. Its main example turns a chat message into a task and opens it again.
- The example page gets a third tab, with the button "add to task" next to every message.

## 10. Testing

- **Access:** each role in each row of section 5, a removed member, a private room and a token of another space.
- **Information disclosure:** the lists across rooms, `ids` and `attachment` never return a task from an inaccessible room, and give no hint of it. Neither does the time of an answer: core says first which rooms the person can read, and the service looks for tasks only there. A task that does not exist takes the same queries as a hidden one.
- **Memory:** many of the largest pages at once do not stop the service at 1 GB, and one person who asks for them does not slow down the others.
- **Concurrency:** many people attaching and detaching things and changing different fields at once; nothing is lost, and the limit of 100 holds.
- **Repeats:** the same `clientId` many times at once creates one task; marking a task as done twice keeps the first time.
- **Speed:** a person's own list with 100,000 tasks in 1,000 rooms; the plan states the measured time.
- **End to end:** the definition-of-done scenario runs in CI on Docker Compose.

## 11. Questions and assumptions

Chosen so that the work can go on, and easy to change before it starts:

1. **A task belongs to a room.** A private list of one person is a private room. The alternative is a second kind of owner, as for mailboxes.
2. **One assigned person.** It was not asked for, but without it a shared list does not say whose turn it is.
3. **No due dates.** They bring time zones and reminders with them, and reminders need notifications.
4. **A private email stays private** when it is attached to a shared task (section 6).
