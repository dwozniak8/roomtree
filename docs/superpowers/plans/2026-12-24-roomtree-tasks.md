# Roomtree: Tasks (Stage 5, Issue #45)

Date: 2026-12-24
Design: [2026-12-23-roomtree-tasks-design.md](../specs/2026-12-23-roomtree-tasks-design.md)

## What was built

1. `apps/tasks`: two tables, all endpoints of section 5, the clean-up after `room.deleted` and `user.deleted`.
2. `packages/service-kit`: three error codes. `hideRoom` and `findReadable` moved there from chat and drive, which had
   the same code twice, and `normalizeAttachment` is the one place that knows how a UUID is written.
   After the review also `authorizeThing` and `authorizeAgain` (from drive), `createPlaces` (from mail) and `createTurns`.
3. `@roomtree/sdk/tasks`, `docs/api/tasks.yaml`, `docs/tasks.md` (runs in CI), images, Compose on port 3704, CI and the
   release workflow.
4. The example page: a Tasks tab, "Add to task" next to messages, files and emails, and the state of the tasks of a
   message next to it in chat.

No new dependency was needed. `p-limit`, which mail and drive use already, is now also one of `service-kit`.

## How the difficult points work

- **Lists across rooms.** Core says which rooms of the space the person can read now, and tasks are looked for only in
  those, room by room. Nothing about the others is in the answer, neither a cursor nor its time. The first version asked
  in the other order, and its time told what is hidden.
- **Things by ID.** Core is asked about a room in every case. When nothing has the ID, this is the space of the person,
  because a room that does not exist would be answered sooner.
- **Large pages.** PostgreSQL measures one row after another and stops when the page has 1 MB, so the rest is neither read
  nor sent (`fitting` in core). Things by ID cannot be cut: when they do not fit, the request gives back its place and
  waits for one of four places for large answers. Such an answer has to be read within 10 seconds, and others wait for up
  to 15, so a few people who do not read delay the others but do not lock them out.
- **Lists at once.** 60 places, 3 for each person, 200 can wait for up to 5 seconds, and one person has a quarter of the
  line. The server key has at most 20 of the places and a line of its own for 200, so a busy backend always leaves 40
  places and the whole other line to people. Refused lists are warnings in the log: the first one, and then a number every
  10 seconds. An answer keeps its place until the operating system has all of it. After 30 seconds the client is disconnected.
- **Paging.** Lists continue after an ID or, for `state=done`, after the time and the ID. Neither moves while a task stays
  in its list. A task that is created or finished meanwhile is above the reader. A finished task that is opened
  and finished again before its page is read also moves there, so it is missing from the remaining pages.
- **Deleted rooms and people.** A write takes a shared lock on the ID of the room or person and then checks core. The
  clean-up takes the same lock exclusively. So the clean-up finds what was written before, and core refuses what
  comes later. This needs no table of deleted rooms.
- **Changes at once.** `PATCH` updates only its fields. The row of the task is locked for every change, which also makes
  the limit of 100 attachments exact. After the wait for the lock the role is checked again.

## Measurements

### Speed

100,000 tasks in 1,000 rooms of one space, 200,000 attachments, 100 people, PostgreSQL in Docker on a laptop. Whole HTTP
requests including the token, 41 of each, page of 50. Before and after the review:

| Request                                              | Before, median / 95 % | After, median / 95 % |
| ---------------------------------------------------- | --------------------- | -------------------- |
| own list, `assigneeId=me&state=todo`                 | 11 / 15 ms            | 7 / 11 ms              |
| own list, `state=done`                               | 15 / 18 ms            | 7 / 8 ms              |
| own list, both states                                | 20 / 30 ms            | 6 / 8 ms              |
| everything that the person can read, 880 rooms       | 35 / 40 ms            | 11 / 13 ms              |
| everything, `state=done`                             | 48 / 51 ms            | 14 / 16 ms              |
| everything, for a person with about 40 rooms         | 27 / 38 ms            | 4 / 5 ms              |
| 100 values of `attachment`                           | 17 / 49 ms            | 28 / 31 ms              |
| one room                                             | 10 / 37 ms            | 4 / 6 ms              |
| everything, for a person who reads all 1,000 rooms   | not measured          | 15 / 18 ms              |
| the same with a page of 200                          | not measured          | 26 / 28 ms             |

A list grows with the number of rooms that the person can read, and no longer with the tasks of the space. For a person who
reads 10,000 rooms, the second review measured 270 to 290 ms for the list without filters, 100 ms with `state` and 21 ms for
the own list. That many rooms are rare, so this stays as it is.

### Time and hidden tasks

A person compares the time for something that exists in a hidden room with something that does not exist, 1,250 pairs of
requests on the same computer. "Right" is how often the slower one was the hidden one; 50 % is a guess.

| What is asked for      | Before: hidden / nothing | Right, 1 pair | After: hidden / nothing | Right, 1 pair | Right, 25 pairs |
| ---------------------- | ------------------------ | ------------- | ----------------------- | ------------- | --------------- |
| `attachment`           | 1.670 / 1.371 ms         | 90 %          | 1.965 / 1.963 ms        | 52 %          | 46 %            |
| `assigneeId`           | 1.168 / 0.928 ms         | 96 %          | 1.885 / 1.887 ms        | 49 %          | 52 %            |
| `cursor`               | 1.140 / 0.906 ms         | 98 %          | 1.861 / 1.869 ms        | 49 %          | 48 %            |
| `ids`                  | 1.250 / 0.997 ms         | 96 %          | 1.129 / 1.128 ms        | 53 %          | 64 %            |
| one task               | 1.295 / 1.015 ms         | 97 %          | 1.128 / 1.123 ms        | 57 %          | 76 %            |
| nothing twice, control | 0.893 / 0.892 ms         | 50 %          | 2.295 / 2.292 ms        | 52 %          | 64 %            |

Messages of chat and files and folders of drive by ID had the same difference in their queries, and got the same change. After
the second review, they also read the content only when core has allowed it: a long message or long metadata took longer than
nothing. Their time was not measured. Mail needs no change: one query looks only among the mailboxes that the person can open.

### Memory

The largest page, 200 tasks or messages at every limit with control characters, in a container with 1 GB. "Other" is
the time of a small request by somebody else meanwhile.

| Requests at once                         | Before                         | After                                         |
| ---------------------------------------- | ------------------------------ | --------------------------------------------- |
| one page of tasks                        | 46.8 MB                        | 0.9 MB, 4 tasks, and a cursor                 |
| 20 or 60 for tasks, by one person        | container killed               | 60: all answered, peak 364 MB, other 15 ms    |
| 200 for tasks, by one person             | container killed               | 83 answered, 117 get `503`, 372 MB, other 10 ms |
| 200 for tasks, by 40 people              | not measured                   | all answered in 1.6 s, 377 MB                 |
| one page of messages                     | 21.4 MB                        | 1.0 MB, 9 messages, and a cursor              |
| 60 for messages, by one person           | 829 MB, other up to 4.7 s      | all answered, 332 MB, other 14 ms             |
| 200 for messages, by one person          | container killed               | 74 answered, 126 get `503`, 358 MB, other 15 ms |
| 200 for 100 tasks by ID, by 40 people    | not measured                   | 29 answered, 171 get `503`, 276 MB, other 10 ms |
| 200 for 100 messages by ID, by 40 people | not measured                   | 38 answered, 162 get `503`, 471 MB, other 28 ms |

- 200 connections of 12 people who never read their answers: 183 MB, and a small request of somebody else takes 6 to 38 ms.
  With 40 such people all places are taken. Others then get `503` until the 30 seconds are over.
- After the second review, with 20 places for the server key and four for large answers, none of these stopped a service:

  | 200 requests at once                   | Tasks                                       | Chat                                        |
  | -------------------------------------- | ------------------------------------------- | ------------------------------------------- |
  | largest pages, by the server key       | all answered, 424 MB, other up to 0.4 s     | all answered, 332 MB, other up to 0.2 s     |
  | 100 by ID, by the server key           | 28 answered, 172 get `503`, 251 MB          | 65 answered, 135 get `503`, 227 MB          |
  | 100 by ID, by 40 people                | 29 to 56 answered, 327 MB, other up to 0.8 s | 41 to 100 answered, 275 MB, other up to 0.5 s |

- People who ask for 23 MB of tasks by ID, never read them, and ask again and again: two of them delay nobody. Four delay the
  next large answer by up to 10 seconds. With eight, half of the other large requests got `503` after 15 seconds. Small
  requests took at most 40 ms in the rounds that were looked at, and none was refused. Peak 319 MB. Sixteen who also held
  three lists each: 373 MB.
- The common lists of rooms have at most 3.2 MB. 400 at once by one person: all answered, peak 338 MB. They have no places.

## Safeguards broken on purpose

29 changes to the code, one at a time, with control runs. 24 were noticed at once. Four were not, and got tests: the lock of a
person in a new task and in a change (one test covered both together), the second check of the room after the lock, and the
case of a UUID in the filter. One stays unnoticed because it changes nothing but speed: the space in the list of a person,
which core checks too.

After the review: 40 more changes. 37 were noticed. Two got tests: a row that is measured after the page is full, and
listeners that stay on a connection. One is seen only with 100,000 tasks: without the second `offset 0` in `withOneOf`,
PostgreSQL goes through all tasks. The speed measurement showed it, and no test does.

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
13. **Can a page have fewer items than `limit`?** Yes, for tasks and messages. It ends at about 1 MB and `nextCursor` says
    that something follows. The alternative, a smaller `limit`, would make ordinary lists slower for the sake of rare ones.
14. **How many lists can be loaded at once?** A person three, and 50 more wait. The server key 20, and 200 more wait, because
    a backend loads lists for many users. With three, 47 of 100 small lists at once got `503`.
15. **What happens to a client that reads slowly?** It is disconnected 30 seconds after its list began. For 1 MB this needs
    about 300 kbit/s; an ordinary page is much smaller.
16. **What if the tasks for `ids` are too large together?** They are all sent, but only four such answers are in memory at
    once, one for each person and two for the server key. They have to be read within 10 seconds: for 25 MB, which is the
    most, this needs 20 Mbit/s, and for 1 MB less than 1 Mbit/s. Leaving some out would look as if they did not exist.
17. **Does the data model change?** Yes. `tasks.space_id` is gone, because nothing reads it any more, and `attachments` has a
    `room_id`. The first migration was changed, because no version has been released.
18. **Can the time still tell something?** The number of rooms that a person can read, including private ones below them, has a
    small effect. For a single task about 5 µs are left, which 25 pairs of requests on the same computer guess right three
    times out of four. Somebody needs the ID for it, and most of its digits are random.
19. **Which IDs of attached things are refused?** `.`, `..` and broken Unicode, in all services. Texts such as titles still
    get a replacement character for broken Unicode, as everywhere.

## Not done here

- The API reference on the website must list `tasks`; the website is in another repository.
