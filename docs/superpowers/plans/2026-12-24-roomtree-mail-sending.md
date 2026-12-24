# Mail: sending and organising (plan 4B)

**Issue:** [#57](https://github.com/roomtree-dev/roomtree/issues/57). **Design:** [mail](../specs/2026-12-23-roomtree-mail-design.md), sections 4, 7, 7.2, 7.3 and 9 to 14, without drive.

A record of what was built and decided. [The mail guide](../../mail.md) says how to use it.

## How a message is sent

1. Look for the `clientId`. If it is known, answer with its result and stop.
2. Clean the HTML, find the original and the sent folder, and write the whole message.
3. Check access again and save the `clientId`. The primary key lets only one request do this, on any replica.
4. Give the message to the SMTP server and save the result.
5. Save the copy and mark the original as answered. A failure here is only logged.

Until step 3 a failure leaves nothing behind. A replica that is lost after it leaves the state `sending`, which
becomes `unknown` after 6 minutes. Right before the message is handed over, the clock of the database must say that
the `clientId` was saved less than a minute ago. The rest takes at most 5 minutes, so nothing is on its way by then.

One window stays. A process that is stopped for minutes exactly while it hands over a message, and continues before
the mail server gives up on it, can still send after another replica has said `unknown`. It is one email, never two.

| What happens                                                         | Result                                          | The same `clientId` again |
| -------------------------------------------------------------------- | ----------------------------------------------- | ------------------------- |
| Nothing or only a part of the text was sent                          | an error                                        | sends                     |
| The server refuses everyone or the message                           | `message_rejected`                              | sends                     |
| The server refuses some recipients                                   | `sent`, with `rejected`                         | never sends               |
| The connection is lost after the whole text, before the answer       | `unknown`                                       | never sends               |
| The copy or the mark fails                                           | `sent`, with `savedToSent: false` for the copy  | never sends               |

When the database is lost after sending, the answer is still right. The row stays `sending` and later becomes
`unknown`, so the message is not sent again.

A replica was also stopped with `SIGKILL` at nine moments of a real request in the example. At most one message
arrived each time.

## Decisions about sending

- **Packages:** the SMTP client and the MIME writer of Nodemailer, which has no dependencies. Its usual
  `sendMail` was not used, because it does not say whether the server may have the whole message.
- **The same `clientId` with another content gives `client_id_conflict`.** The row has a keyed hash of the
  request, so nobody can guess the content from it. When the old key is removed from
  `MAIL_ENCRYPTION_KEYS`, a repeat gives the conflict too, and still sends nothing.
- **A `clientId` counts for one person in one mailbox,** and is forgotten after 30 days.
- **Repeats answer with `200`,** and the reasons of refused recipients are then `null`, because rows have no
  text from the server. Refused recipients are saved as their places in the request.
- **A temporary refusal (4xx) also gives `message_rejected`.** Mail has no queue, so the person decides.
- **The envelope and `From` always have the address of the mailbox.** A request cannot set them.
- **The copy in the sent folder keeps Bcc,** as mail programs do. The message that is sent never has it.
- **HTML is cleaned with the list for received messages.** It may quote a stranger. Images from the internet
  stay, and `data:` images are removed.
- **An answer brings only the images that its HTML shows, a forwarded message all attachments.** They are read
  from the mail server in parts. Attached emails go as files, because as emails they would have to be sent
  exactly as a stranger wrote them.
- **`answers` and `forwards` cannot be used together,** and 100 recipients is the limit for all three fields.
- **Only ASCII addresses are accepted.** Others need `SMTPUTF8`, which many servers do not have.
- **Nodemailer cannot read files or addresses.** Both are turned off for the message and each attachment, and a
  request has no field that could name one.
- **A refused password pauses sending like reading,** but separately, because the servers can differ.
- **`SMTP_HOST` is required.** Port 465 means TLS from the start, every other port STARTTLS.

## Decisions about organising

- **`PATCH` answers with `message`,** which has a new ID after a move. It is `null` when the server does not say
  where the message is and it cannot be found.
- **The destination is checked before any flag changes.**
- **A server without `MOVE` gets a copy first and then a deletion.** If it is lost in between, there are two
  messages and never none.
- **A server without `UIDPLUS` cannot delete one message alone,** and `EXPUNGE` would also delete what other
  programs have marked. There, the message is only marked as deleted. Mail hides marked messages everywhere, so
  a page can be shorter than its limit, and the totals of a folder can be higher.
- **`DELETE` without a folder for the trash gives `folder_not_found`** and deletes nothing.
- **Only a message in the trash itself is deleted for good.** From a folder below the trash, it moves to the trash.
  A frontend can then compare the folder of a message with the role, and ask first.
- **A role needs a mark of the server, or a name at the top or directly below the inbox.** ImapFlow also guesses
  roles from names at any depth. `Clients/Bin` was then the trash, and `DELETE` there deleted for good. One
  function now decides for the list of folders, `DELETE` and the copy of a sent message.
- **A change to a message that is gone gives `message_not_found`,** also when only a flag would change.
- **A change that the server refuses gives `change_refused`.**

## Memory

Measured with 2 GB in the example. Each sent message has 18.5 MB of files, 25 MB when encoded. At most four such
messages are sent at once, and 20 wait for up to 30 seconds.

| At once                                  | Memory at most |
| ---------------------------------------- | -------------- |
| Nothing                                  | 152 MB         |
| 1 sent                                   | 222 MB         |
| 4 sent                                   | 341 MB         |
| 8 sent                                   | 420 MB         |
| 20 sent, all done after 13 s             | 446 MB         |
| 8 opened with 25 MB of text              | 1,388 MB       |
| 8 sent and 8 opened                      | 1,458 MB       |
| 24 sent and 8 opened                     | 1,527 MB       |

Meanwhile, the slowest list of another person took 0.46 seconds, and none failed.

A message is in memory once while it is sent, because its size has to be known before, and the copy has to be the
same message.

One mailbox can use a quarter of each waiting line: 5 large messages, 50 small ones and 25 pages, besides those that
have a place. Before, the requests of one person could fill the line for everyone.

In the example, while Ada forwarded a message of 9 MB 40 times at once, Ben's forward took 0.7 seconds. While she
loaded 150 lists, all 10 of his worked. Ada got 7 of her 40 and 29 of her 150, and `service_unavailable` for the rest.

The attachments of a forwarded message are loaded one after another. When it fails, its place is free only after
nothing is loading any more.

## Limits that stay

- A mail server that needs more than 120 seconds to answer outlasts the HTTP connection. The client repeats the
  request and gets the result.
- After a database is restored from a backup, mail does not know what was sent since then.
- On a server with namespaces, a folder outside the personal one is listed but cannot be opened, because ImapFlow
  puts the prefix in front of its path. This was so in 4A.
- The mail server of the example delivers only to its own mailboxes.

## Left for later

- Files from drive in a message, and attachments saved to drive (4C). `attachments` is refused until then.
