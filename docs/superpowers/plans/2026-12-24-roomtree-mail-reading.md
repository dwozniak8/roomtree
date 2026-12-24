# Mail: mailboxes and reading (plan 4A)

**Issue:** [#43](https://github.com/roomtree-dev/roomtree/issues/43). **Design:** [mail](../specs/2026-12-23-roomtree-mail-design.md), sections 3 to 6, 7.1 and 9 to 14, without sending, organising and drive.

A record of what was built and decided. [The mail guide](../../mail.md) says how to use it.

## The trial of section 12

Measured on an Apple M3 with the images for arm64.

|                                                    | docker-mailserver 17.0.0             | Stalwart 1.3.2                                                               |
| -------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------- |
| License                                            | MIT                                  | AGPL-3.0 or a proprietary one                                                |
| Compressed image, amd64 / arm64                    | 294 / 287 MB                         | 146 / 139 MB                                                                 |
| Memory without load                                | 37 MB, with its filters turned off   | 70 MB                                                                        |
| Start without questions                            | yes, accounts come from a file       | only with a recovery mode, an API request and a restart                      |
| Loads something from the internet                  | no                                   | its web interface                                                            |
| IMAP operations of 4A                              | all                                  | all, but it searches the `Message-ID` only after `headers` is added to its index |

**docker-mailserver is in the example and in all tests.** A smaller set of tests runs against Stalwart. Dovecot alone (65 MB) was not chosen, because plan 4B also needs SMTP.

A folder with 100,000 messages, through the service: first page 0.1 s, next page 0.13 s, unread 0.03 s, by sender 0.25 s (first time 1 s), in the text 1.5 s, one reference 0.2 s, 50 references 0.55 s.

## Decisions

- **Packages:** ImapFlow, PostalMime and sanitize-html as designed; `tarn` for the connections of a mailbox, `tinypool` for the threads, `libbase64` and `libqp` to decode attachments as a stream. `generic-pool` repeats failed logins, and `piscina` brings a native package.
- **Messages are parsed in other threads,** with 10 seconds and 512 MB each. A crafted message ends its thread and gives `message_too_large`. Lists and messages have separate threads.
- **Every request asks `core` first.** Connections are kept for each mailbox and never shared. A new password closes the old connections.
- **A refused password is tried again after 5 seconds, then after twice as long each time, up to 5 minutes,** so that the mail server does not block the address of the service. The first pause is short because docker-mailserver refuses the right password, with `AUTHENTICATIONFAILED`, for 2 to 3 seconds while it reads its accounts again.
- **A personal mailbox also needs a role in some room of its space.** Otherwise a member who was removed everywhere would keep it.
- **Port 993 means TLS from the start, every other port means STARTTLS.** Without it, no password is sent.
- **Only the code of an IMAP error is logged.** Its text comes from the server and can contain addresses.
- **`MAX_MESSAGE_BYTES` limits the displayed text while reading,** not the attachments, which are streamed. A download holds no connection between its parts.
- **`NIL` instead of content means that the message was just deleted.** Dovecot answers like this for a moment. A download then breaks off with an error, because a file that ends early would look complete.
- **References with the same `Message-ID`:** the message that arrived first wins, because anyone can send a copy later.
- **`GET /v1/messages` also returns `unavailable`,** the references whose mailbox cannot be read at the moment. Without it, they would look deleted.
- **`data:` images and relative links are removed** from HTML. The SDK puts in the images that came with the message.
- **The SDK accepts `application/octet-stream`** when the caller does not ask for JSON. It refused every download before.
- **The sample backend assigns the mailboxes of the example,** with a server key that only mail accepts. A third mailbox is for the guide.
- **The example turns TLS off** in a network that only mail and the mail server share, and that has no way to the internet.
- **The license check accepts** `MIT-0` (PostalMime) and `MIT OR EUPL-1.1+` (a dependency of ImapFlow; we use it under MIT).

## Decisions after the review

- **An address field has at most 100 people** or 10,000 characters, and names, addresses and subjects have limits
  too. The thread that parses a header applies them, and `incomplete` names the fields that are longer. Before,
  200 emails with 60 KB of recipients each made an answer of 62 MB, and five lists at once ended a service
  with 2 GB. The limit of characters was added because 100 long names still made 11 MB.
- **At most 16 pages of 50 headers are in memory,** for all requests, and 2 of one mailbox. A longer list loads
  them one after another, so other people get their turn. A page that the mail server has not sent after 2
  seconds gives its place away, so a slow server does not hold up everyone. More than 100 waiting pages, or
  one that waits for more than 20 seconds, give `service_unavailable`. Waiting uses no connection.
- **`incomplete` has `from` when an email has several authors,** because the parser returns only the first.
- **Attachments have the same kind of limit:** a `Content-ID` above 255 characters is left out, and a message
  with more than 1,000 attachments gives `message_too_large`.
- **`GET /v1/messages` skips folders that are gone or closed** (`NONEXISTENT`, `NOPERM`). When a folder cannot be
  read for another reason, only references that were found nowhere else are in `unavailable`.
- **A message number is between 1 and 4294967295.** Anything else is refused before the mail server sees it.
- **A running download checks access every 10 seconds,** including whether the person is blocked, which
  otherwise only the start of a request finds out.
- **`hasRemoteImages` counts only `<img src>`.** Everything else that loads an image is always removed.
- **`loadImages` loads at most 50 images,** four at a time, and adds at most 25 MB. An image counts wherever it
  appears, because the page then has a copy for each.

Measured with 2 GB of memory and 200 emails with 60 KB of recipients in each mailbox, `limit=200`:

| Lists at once            | Slowest list | Memory at most | Folders of someone else | Their own list |
| ------------------------ | ------------ | -------------- | ----------------------- | -------------- |
| 5, of one mailbox        | 3.9 s        | 508 MB         | 24 ms                   | 0.4 s          |
| 5, of 5 mailboxes        | 3.9 s        | 573 MB         | 60 ms                   | 0.7 s          |
| 30, of one mailbox       | 24 s         | 560 MB         | 44 ms                   | 0.4 s          |
| 30, of 15 mailboxes      | 23 s         | 649 MB         | 108 ms                  | 5.4 s          |

With 150 lists at once, 63 were refused, almost all of them with `service_unavailable`, and the others took up to 78
seconds. Memory stayed below 800 MB and the service kept running. A few got `mail_server_unavailable`, because
the test used more connections for one account than Dovecot allows.

## Left for later

- Sending and organising (4B), and files from drive (4C).
- A server that does not search the `Message-ID` header finds no references, and mail cannot tell. The guide names this requirement.
- A folder list does not say how many messages have attachments, and lists have no such field.
