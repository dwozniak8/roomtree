# Mail: files from drive (plan 4C)

**Issue:** [#58](https://github.com/roomtree-dev/roomtree/issues/58). **Design:** [mail](../specs/2026-12-23-roomtree-mail-design.md), section 8, with sections 3, 7.3 and 11, and [drive](../specs/2026-12-23-roomtree-drive-design.md), section 10.

A record of what was built and decided. [The mail guide](../../mail.md#files-from-drive) says how to use it.

## How mail calls drive

Mail is the first service that calls another. It uses the public API of drive through the SDK, as an adopter would.

- **Every request goes to `DRIVE_URL`,** with the token of the person who made the request to mail. Redirects are not
  followed, and addresses in responses are not used. The token goes nowhere else.
- **New in the API of drive:** `GET /v1/files/{id}/content` gives the content to a token or the server key, always as a
  download. Before, only the links in a response led to the content, and mail must not follow those. The storage was
  never involved: drive itself serves its links.
- **Drive decides.** Mail has no rule of its own about rooms, folders, sizes or space, and passes on the errors that
  the person can do something about. Everything else becomes `drive_unavailable`. The log has the code of drive
  and the ID of the request in the logs of drive, but never the token or a name.

## Attaching

1. Look for the `clientId`. A repeated request gets its result without drive.
2. Load the data of all files. A missing, inaccessible or unfinished one gives `attachment_unavailable`, with its place
   in the list. The encoded sizes are added up before anything is loaded.
3. Load the content into the message, one file after another, and compare each SHA-256 with the one of drive.
4. Continue as in plan 4B: only a complete message gets its `clientId` saved and is sent.

An email that fails until step 4 leaves nothing behind, so the `clientId` can be used again. The checksum
finds content that is cut short, also when the end of the response looks regular, and content that was changed on the
way. `attachments` is part of the fingerprint of the request.

## Saving

Drive needs the exact size before the content, and the mail server knows it only approximately. Mail therefore loads
the attachment twice: once to measure it, once to upload it. The alternative is to keep it in memory, with a limit
of our own. The checksum of the first pass makes drive refuse the second if it differs. Between the two, mail checks
again that the person can open the mailbox.

After a failed upload, mail deletes the announced file. If drive cannot be reached for that, its own cleanup does it
after a day. Until then only the uploader sees the file, without content.

## Decisions

- **Without `DRIVE_URL`, both functions give `422 drive_not_connected`.** Mail checks only the form of the address at
  startup, so an outage of drive stops nothing else.
- **`503 drive_unavailable` is separate** from `mail_server_unavailable` and `service_unavailable`.
- **Saving twice makes two files,** as uploading twice does. The first may have been renamed, moved or deleted, or
  the other room may have been meant. A marker in the file would tell its readers about the mailbox.
- **Saving answers with `{ "type": "drive.file", "id": … }`,** which goes into `attachments` of an email or a
  chat message as it is.
- **Drive has 15 seconds for each answer** and for each part of a content, and 40 seconds for all content of a request.
  The time in which the mail server loads the next part does not count as a delay of drive.
- **`token_expired` of drive is passed on,** so that the client renews the token. Other refused tokens mean that the two
  services are configured differently, and give `drive_unavailable`.
- **Emails and `multipart` types go as `application/octet-stream`.** Of the parameters of a type, only the
  `charset` of a text is kept.
- **An attachment without a valid type** becomes `application/octet-stream`. Names were already cleaned for downloads,
  and drive accepts every one of them.
- **Up to 20 files,** as in chat.

## Memory

Measured with 2 GB for mail in the example. Each file has 18.4 MB. Saving first had no limit: 24 messages, 8
saved attachments and 8 opened messages then used 1.95 GB. Now large attachments share the four places of large
messages.

| At once                                             | Memory at most |
| --------------------------------------------------- | -------------- |
| 4 sent                                              | 394 MB         |
| 20 sent, all done after 6 s                         | 458 MB         |
| 20 saved, all done after 15 s                       | 458 MB         |
| 24 sent, 24 saved and 8 opened, five times in a row | 1,923 MB       |

The last row includes the cache of the system; the service itself used 1,820 MB at most. Opening eight messages with
25 MB of text alone takes 1,607 MB of it. 24 of the 48 waited in vain and got `service_unavailable`. The slowest list
of another person took 0.7 seconds, and none failed.

## Found on the way: a message at the time limit broke the next one

CI failed once in the test with crafted messages: a harmless message got `internal_error`. When the time limit stops
a thread whose answer is already on its way, `tinypool` 2.2.0 gives the next message to that same thread, and it fails
with "Terminating worker thread". The review measured it with a free main thread, too: 27 of 487 following messages
failed, and none of 590 with `piscina`. So the defect is proven. That it caused the failure in CI is not, because CI
did not log the text of the error; nothing else that was tried gave such an error.

Now `piscina` is used, from which tinypool was made. It closes the connection to a thread before it stops it. It
reports a thread that runs out of memory right at the time limit as an event, which would stop the service, so mail
handles that. Its optional native package is left out. An error of the parser is now logged with its place in the
code, still without its text.

## Found in the review: a time limit that stopped working

Node.js passes the `signal` of a `Request` on to the body of its response only while the `Request` exists. The SDK
gives `fetch` such a `Request`, and nobody held it after the headers had arrived. After the next garbage collection,
the limits for the content of a file did nothing: a silent drive kept a request for five minutes, and one that sends a
byte per second without a known end. Four of them took all places for large messages. Content that nobody wanted any
more kept its connection for the same reason.

- **The SDK** now holds the request for as long as somebody reads the response. This also repairs the `signal` of
  every program in Node.js that downloads a file, and of `uploadFile` while the answer is loading.
- **Mail** also ends the read itself at the limit, so a place becomes free whatever `fetch` does. This closes the
  connection as well.

Other signals are not affected: the storage of drive is called without `fetch`, and requests with JSON through the
client hold their `Request` until the answer is complete.

Two smaller findings: when the answer to announcing a file is lost, the log now says `file_may_be_left`; and the same
file cannot be attached twice by writing its ID in upper case. This also holds in chat, because the rule is shared.

## Limits that stay

- If the connection breaks after drive has stored a file but before it has said so, mail deletes the file. If that
  fails too, the file stays although the request has failed. The log says `file_not_removed`.
- If the client of mail disconnects while an attachment is saved, saving goes on.
- A saved attachment is not scanned for viruses.

## Left for later

- Public links for files that are too large for an email would be a feature of drive.
