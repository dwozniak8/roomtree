# Roomtree: Tasks (Stage 5, Issue #45)

Date: 2026-12-24
Design: [2026-12-23-roomtree-tasks-design.md](../specs/2026-12-23-roomtree-tasks-design.md)

## What was built

1. `apps/tasks`: two tables, all endpoints of section 5, the clean-up after `room.deleted` and `user.deleted`.
2. `packages/service-kit`: three error codes. `hideRoom` and `findReadable` moved there from chat and drive, which had
   the same code twice, and `normalizeAttachment` is the one place that knows how a UUID is written.
3. `@roomtree/sdk/tasks`, `docs/api/tasks.yaml`, `docs/tasks.md` (runs in CI), images, Compose on port 3704, CI and the
   release workflow.
4. The example page: a Tasks tab, "Add to task" next to messages, files and emails, and the state of the tasks of a
   message next to it in chat.

No new dependency was needed.

## How the difficult points work

- **Lists across rooms.** The database of tasks finds the rooms in question, core says which of them the person can read
  now, and the page is read only from those. Nothing about the others is in the answer, neither a short page nor a
  cursor.
- **Paging.** Lists continue after an ID or, for `state=done`, after the time and the ID. Neither moves while a task stays
  in its list. A task that is created or finished meanwhile is above the reader. A finished task that is opened
  and finished again before its page is read also moves there, so it is missing from the remaining pages.
- **Deleted rooms and people.** A write takes a shared lock on the ID of the room or person and then checks core. The
  clean-up takes the same lock exclusively. So the clean-up finds what was written before, and core refuses what
  comes later. This needs no table of deleted rooms.
- **Changes at once.** `PATCH` updates only its fields. The row of the task is locked for every change, which also makes
  the limit of 100 attachments exact.

## Measurements

100,000 tasks in 1,000 rooms of one space, 200,000 attachments, 100 people, PostgreSQL in Docker on a laptop. Whole HTTP
requests including the token, 41 of each, page of 50:

| Request                                            | Median | 95th percentile |
| -------------------------------------------------- | ------ | --------------- |
| own list, `assigneeId=me&state=todo`               | 11 ms  | 15 ms           |
| own list, `state=done`                             | 15 ms  | 18 ms           |
| own list, both states                              | 20 ms  | 30 ms           |
| everything that the person can read                | 35 ms  | 40 ms           |
| everything, `state=done`                           | 48 ms  | 51 ms           |
| 100 values of `attachment`                         | 17 ms  | 49 ms           |
| one room                                           | 10 ms  | 37 ms           |

The own list uses the index `tasks_assignee` for both of its queries, 0.6 ms each. `attachment` uses
`attachments_thing`. A list without `assigneeId` and `attachment` reads all tasks of the space to find their rooms, about
15 ms here. That time grows with the space.

## Safeguards broken on purpose

29 changes to the code, one at a time, with control runs. 24 were noticed at once. Four were not, and got tests: the lock of a
person in a new task and in a change (one test covered both together), the second check of the room after the lock, and the
case of a UUID in the filter. One stays unnoticed because it changes nothing but speed: the space in the list of a person,
which core checks too.

## Questions and adopted answers

1. **What does `assigneeId=me` mean with the server key?** `400 validation_failed` for the field `assigneeId`: the key is
   nobody. For the same reason `me` cannot be used to filter by a person whose ID is really `me`.
2. **What does `GET /v1/tasks` answer to the server key?** With `ids` it works. Without, `401 credentials_required`, as on
   every route that needs a user token.
3. **Can `ids` be combined with filters or pages?** No, `400 validation_failed`, so that no filter is silently ignored.
4. **Which error does a member get for deleting the task of somebody else?** `insufficient_role`. The design has no code of
   its own for it, and an admin role is what is missing.
5. **How many things can a new task have?** 100, the limit of a task, not the 20 of a message. More gives
   `too_many_attachments` in both places.
6. **Is the same UUID in another case the same thing?** Yes. It is stored in lower case. Other IDs stay as they are.
7. **Is detaching what is not attached an error?** No, `204`, like attaching twice changes nothing.
8. **Can someone who lost access be sent again as `assigneeId`?** Yes, if they are assigned already: a form can send all
   its fields.
9. **Do attachments in the answer say who added them?** Yes, `addedBy` and `addedAt`, from the data model.
10. **Is `metadata` null or empty when it is not set?** An empty object, as for rooms.
11. **Does "Add to task" on the page suggest a title for an email?** No. The subject of a private email would reach the
    room with one careless click. For messages and files the task is in their own room, so the text is suggested.
12. **In which room does the page create a task?** In the open one.

## Not done here

- The API reference on the website must list `tasks`; the website is in another repository.
