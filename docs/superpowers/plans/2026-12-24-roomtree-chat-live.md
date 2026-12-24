# Roomtree: Live Delivery of Chat (Plan 2B)

Date: 2026-12-24
Design: [2026-12-23-roomtree-chat-design.md](../specs/2026-12-23-roomtree-chat-design.md), sections 5 to 7 and 10 to 12

## What was built

1. `apps/chat`: `GET /v1/live` with the protocol of section 7. `live/notices.ts` hides LISTEN/NOTIFY behind `publish`
   and `subscribe`.
2. `@roomtree/core`: one query that says which of many people can read a room now.
3. `packages/service-kit`: a service can take over upgrades, and identify a person outside of a request.
4. `connectChat` in `@roomtree/sdk/chat`, for browsers and Node.js 24.
5. `docs/api/chat-live.yaml`, AsyncAPI 3.0.0, generated from the zod schemas that check the messages. CI compares it, and a
   test compares the types with those of the SDK.
6. The example page: messages, edits, deletions and unread counts arrive live, and the state of the connection is visible.

New in chat: `ws`, and `pg` and `p-limit`, which other packages use already. For its tests: `ajv`, `yaml` and
`@asyncapi/specs`.

## How the difficult points work

- **Order.** The number of a change is taken in the transaction that writes it, and the notice is in the same
  transaction. A replica loads the messages of a room one turn after another. A client keeps the state with the highest
  number and asks for what is missing between two numbers.
- **Access.** Before each delivery one query asks core who of the connected people can read the room. Only they get
  something. A person with the room open who lost access gets `closed` and nothing else.
- **What may be missing.** After a lost LISTEN connection, a failed query or more than 1,000 waiting changes, clients get
  `resync` and compare numbers. LISTEN is probed every 15 seconds, because a connection can die without a word.
- **After a restart.** Clients wait for random, growing times. The first page of a room on the screen goes before the
  catching up of others, and `503` for a list means "again later", never "give up".
- **Memory.** 1 MB may wait for one client. When 128 MB wait for all together, 64 KB are the limit for each.
- **Closing.** Clients get `1012`. Those that do not answer are cut off after 3 seconds.

## Measurements

Clients, chat and PostgreSQL in Docker on the same laptop, so the clients take a part of the processor.

| From the request to the delivery | Median  | 95 %    | Last client, median / max |
| -------------------------------- | ------- | ------- | ------------------------- |
| 1 connection                     | 27.5 ms | 32.4 ms | 27.5 / 34 ms              |
| 1,000 people in the room         | 43.0 ms | 54.5 ms | 52.8 / 62 ms              |
| 5,000 people in the room         | 62.7 ms | 88.3 ms | 80.2 / 105 ms             |

| 50 writers  | With `NOTIFY`  | Without        |
| ----------- | -------------- | -------------- |
| in one room | 500 writes/s   | 585 writes/s   |
| in 50 rooms | 1,685 writes/s | 1,895 writes/s |

| A busy room with 5,000 people | Delivery in another room, median / 95 % | Delay in the busy room, median / 95 % |
| ----------------------------- | --------------------------------------- | ------------------------------------- |
| quiet                         | 22 / 33 ms                              |                                       |
| 10 messages per second        | 12 / 43 ms                              | 39 / 55 ms                            |
| 50 messages per second        | 43 / 74 ms                              | 76 / 119 ms                           |

- All 2,170,000 deliveries of the last row arrived. The process had 306 MB.
- Idle connections: 161 MB at the start, 216 MB with 1,000, 242 MB with 5,000 and 295 MB with 9,999.
- The query for readers in core: 1,000 people 19.4 ms before and 8.2 ms after a change, 5,000 people 82.4 and 19.4 ms.
- 200 clients that do not read, and 300 messages of 60 KB: the process had at most 88 MB, and another request took 9 ms
  (median).
- After a restart, 1,000 clients were connected and had what they missed 5.6 s after chat answered again. With 300 clients
  it took 1.4 s, and with 50 clients 6.4 s: the pauses of the clients are random.
- A load test like these two has to run in a container network of its own with a memory limit, and grow slowly from 20 clients. A
  first attempt over published ports stopped Docker's engine.

## Safeguards broken on purpose

51 changes to the code were tried one at a time, and one of them did not fit the code. Nine were not noticed at first:

- Seven got tests: a client that ended stays in its room, closing does not wait for deliveries, counts reach a
  connection to another space, a delivery after the token has expired, the smaller limit for a full service, all pages after
  `resync`, and waiting on after the connection is back.
- One change removed code that did nothing, so the code is gone.
- One remains: own messages are not counted as unread. Sending moves the read position, which has the same effect.

The core query, the upgrades and the documented errors had failing tests first. For the notices, the live connection and the
client of the SDK the code came first, and the tests were checked by breaking it.

## Found by CI

- **A new signing key ended live chat for good.** After a restart the client was `disconnected` already, so it did not
  report the reason `invalid_token` of the next attempts, and the application kept its old token. Now every attempt that ends
  with a reason is reported, and the first refused token is followed by a short pause.
- The other failures were in tests and in the guide. Tests of live chat now force the situation they are about, for example a
  refused list, and wait for it instead of a time.

## Found by the review

- **The client gave up too early.** Any `403` or `404` closed a room for good, also one of a proxy. Now only answers with a
  code of Roomtree do. An answer without valid content means "try again", and no longer ends a Node.js process.
- **A `token` function that never answered** stopped all catching up. The time limit now covers the whole request.
- **A restored backup** made the client ask 1,000 times a second. Now it drops the room and loads it again. No loop of the
  client repeats without a pause any more, whatever the service answers, and the pauses grow when this happens again and again.
- **Strangers could keep everyone out:** a refused connection kept its place for 10 seconds.
- **An unknown notice disconnected people,** which would have happened during an update to plan 2C.
- **An unread count could reach a person** who had lost access while it was counted.
- **A pooler in transaction mode** accepted everything and delivered nothing, without a word.
- **On the example page,** the tasks of a lost room and open forms with its text stayed visible.
- One test ignored that a slow computer refuses some of 101 messages at once. Tests like it now send groups and check
  every answer.

Every point except the last had a failing test first. Of 13 changes that broke the new code of the service, four were not
noticed at first and got tests. A database that was away for 40 seconds, and one that was restored, were tried with the
real service: the client had the state of the database afterwards.

## Questions and adopted answers

1. **What is in a notice?** The room, the number, and the IDs of the message and the space, but no content.
2. **How does a client find a dead connection?** With `ping` and `pong` as messages, because browsers cannot send the
   ping of the protocol. The design does not list them.
3. **What does `unread` contain?** Also `lastNumber`. Zero means that nothing is unread or the room is not followed any more.
4. **What is the expiry in `authenticated`?** `expiresIn` in seconds, because the clock of a client can be wrong.
5. **Which close codes are new?** `1009` for more than 16 KB, from the library, and `1013` when something is not available or
   there are too many connections.
6. **How many connections?** 20 for a person and 10,000 for a replica, counted once the token is accepted. The next one is
   refused, and no working one is closed for it. See question 19 for those without an accepted token.
7. **When is a blocked person disconnected?** With the next change in a room that they have open. Until then they
   receive nothing.
8. **Does a client hear that it lost a room which is not open?** No. Its unread count stays until the list is loaded again.
9. **How often do unread counts arrive?** For new messages at most once a second for each room, and less often when counting is slow.
10. **Why `ws` and not `@fastify/websocket`?** The plugin takes over all upgrades, also `h2c` that Java's client sends with
    ordinary requests.
11. **What does a client load that was away for long?** All changes, page by page. It does not start again with the newest page.
12. **Can a room be opened twice in one client?** Yes, for two places on one screen. The service is told to close it when the last place closes.
13. **What is live on the example page?** Chat only. Files, names and tasks are still loaded every 3 seconds.
14. **Who can edit and delete on the page?** Only the author, and deleting takes two clicks. An admin can delete others' messages
    with the API.
15. **Which AsyncAPI version?** 3.0.0. The parser suggests 3.1.0, which changes nothing for this document.
16. **Is there room for plan 2C?** Yes. Clients ignore unknown types, so `typing`, `presence` and reactions can be added. An older
    service closes the connection when it gets an unknown type, so services have to be updated first.
17. **How often is `onState` called?** For each change, and for each attempt that the service ends with a reason. The same
    state can therefore come again.
18. **Where does the program of the guide run?** In the backend of the example, which has the SDK installed as a package.
19. **What about connections without an accepted token?** They have 5,000 places of their own, of which 1,000 may not have
    sent anything. A refused one is cut off after 1 second instead of 10. When the places are full, one that is about to
    end goes first, and otherwise the new one is refused. Somebody can still fill these places on purpose, so public
    installations need a limit for each address in their proxy.
20. **When does a connection give its place back?** When it is closed completely, so slow ends cannot be used to have more than 20.
21. **What does a client do when the numbers go back?** It forgets the room and starts with the newest page. It notices this
    when it asks, so not if the room has had as many changes again since then.
22. **What happens when `token` returns the token of another person?** The client compares `sub` and stops with
    `different_identity`, before anything is sent. It does not compare the space, because that has several names (your
    ID, ours, a child room). The service ends the connection when the next token is for another space. It does not switch by itself, because the application still shows the
    data of the first person. A token that cannot be read is not compared.
23. **How is a pooler in transaction mode found?** Each replica sends a notice to itself over the pool, at the start and every
    15 seconds. Without an answer after 5 seconds, it logs an error that names `DATABASE_URL`, and tries again. When the
    pool cannot send, nothing is concluded from that.
24. **What can a blocked person still receive?** `pong`, `resync`, and `closed` for a room that they had open. The guide says so.
25. **Is a hidden room refused as fast as a missing one?** Almost: about 5 µs later. The way in which lists do it leaves
    about the same difference, so nothing was changed.
26. **Which reasons does `onState` pass on?** Only those with a close code of the service. Others can be texts of a library.
