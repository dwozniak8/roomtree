# Roomtree: Mail Design (Stage 4)

Date: 2026-12-23
Status: approved

This document builds on the [foundation design](2026-12-23-roomtree-foundation-design.md). Identity, rooms, roles, errors, lists and deployment work as described there unless this document says otherwise. Files come from the service in the [drive design](2026-12-23-roomtree-drive-design.md).

## 1. Goal

Mail lets people read and send email in the adopter's application, using the adopter's own mail server. A person signs in only to that application and never sees a mailbox password. As before, we ship no UI.

**Definition of done:** a developer from outside the team, using only the documentation, starts Docker Compose and assigns a mailbox to a person. That person, with nothing but a Roomtree token, reads a message, answers it with a file from drive attached, and saves a received attachment to a room. Another person cannot see any of it.

### Scope

- mailboxes that belong to one person, and mailboxes shared by a room
- folders with their number of unread messages
- listing, reading and searching messages, and downloading attachments
- sending, replying and forwarding
- marking as read or unread, moving, and deleting
- attaching files from drive, and saving received attachments to drive

It is delivered in three plans:

| Plan | Delivers |
|---|---|
| 4A | mailboxes and reading: the service, its image, a mail server in Compose, SDK and documentation |
| 4B | sending, replying, forwarding, and organising messages |
| 4C | files from drive in both directions |

Plan 4C needs plan 3A of drive. Nothing here needs plans 3B and 3C.

### Out of scope

- being a mail server: receiving mail from the internet, spam filtering, DNS records and delivery belong to the adopter's server
- creating mailboxes on that server (section 5)
- Gmail, Microsoft 365 and other servers that require OAuth
- access from Outlook or a phone's mail application
- drafts, signatures, filters and automatic answers
- live notifications about new mail; these need the WebSocket of chat plan 2B first
- encrypted and signed messages (S/MIME, PGP)

## 2. Decisions

| Topic | Decision |
|---|---|
| Mail server | one per installation, set by the administrator; any server with IMAP and SMTP |
| Where messages are | only on the mail server; Roomtree keeps no copy |
| Owner of a mailbox | either one person or one room |
| Who creates a mailbox | the administrator or the adopter's backend, first on the mail server and then in Roomtree |
| Passwords | stored by Roomtree, encrypted; never returned |
| Files from drive | sent as real attachments, not as links |
| Between services | only public APIs, with the token of the person |
| HTML of messages | cleaned by the service; remote images are blocked unless requested |
| Protocols | existing packages, no IMAP, SMTP or MIME code of our own |

## 3. Architecture

```
frontend ──(HTTP + token)──► mail replica ──► core database (roles)
                                  ├─────────► mail database (mailboxes, encrypted passwords)
                                  ├─────────► mail server (IMAP: read, SMTP: send)
                                  └─────────► drive (files, with the person's own token)
```

- `apps/mail` depends on `service-kit` and `core`. It has its own database, set in `DATABASE_URL`.
- The address of the mail server comes only from the configuration. No request can make the service connect to another address.
- New dependencies: ImapFlow for reading, Nodemailer for sending, PostalMime for parsing and sanitize-html for cleaning HTML. Their own licenses are MIT or MIT-0; CI checks those of everything they bring along.

**Why no copy of the messages.** A copy would make lists and search faster. In return it would need constant synchronisation, more space, and a second place that holds private correspondence. If a server turns out to be too slow, an index of headers can be added later without a change to the API.

### Services that use each other

So far no service has called another. Mail is the first, because the bytes of a file must get from drive into an email without passing through the browser. This becomes a rule of the foundation, for this service and later ones:

- **A service uses only the public API of another service,** the same one that adopters use. There are no internal endpoints and no access to another service's database. What Roomtree can integrate, an adopter can integrate too.
- **It forwards the token of the person who made the request.** The other service checks access as if that person had asked. No service gets rights of its own.
- **The connection is optional.** Its address is in the configuration, and without it the service works without that function.
- **A missing function is added to the public API** of the service that owns the data, not worked around by the one that needs it.

A service calls another only when it needs the content itself. To point at something, the reference in `attachments` is enough: chat still does not call drive.

## 4. Data model

| Table | Fields |
|---|---|
| `mailboxes` | `id` (UUID), `space_id`, `user_id` or `room_id` (exactly one), `address`, `name`, `username`, `password` (encrypted), `created_at`, `updated_at` |
| `sends` | `mailbox_id`, `author_id`, `client_id`, `message_id`, `state`, `created_at` |

- `address` is unique in the installation, compared without regard to case.
- One person or room can have several mailboxes.
- A mailbox always belongs to one space. A token for another space does not show it, as with rooms.
- `sends` exists only to prevent sending twice (section 7.2). It contains no recipients, subject or text, and a row is deleted after 30 days.

### Access

| Owner | Read | Send, mark, move and delete |
|---|---|---|
| person | that person | that person |
| room | `viewer` | `member` |

- Nobody else can open a personal mailbox, not even an admin of the space.
- The server key assigns mailboxes, but does not open any mail.
- A shared mailbox has one state for everyone. When one person marks a message as read, it is read for the whole room.
- Reading a message does not mark it as read. The frontend decides and sends `PATCH`, so a `viewer` never changes anything.
- Without access the answer is `404 mailbox_not_found`, the same as for a mailbox that does not exist.
- Access is checked in `core` with every request, so a disabled person or a removed member loses it at once.

## 5. Assigning mailboxes

IMAP and SMTP cannot create a mailbox, and every mail server has its own way to do it. The adopter therefore creates it there first and then tells Roomtree about it. All of these need the server key:

| Endpoint | Action |
|---|---|
| `POST /v1/mailboxes` | assign a mailbox: `spaceId`, `userId` or `roomId`, `address`, `password`, and optionally `username` (defaults to the address) and `name` |
| `GET /v1/mailboxes` | list the assigned mailboxes, without passwords; `userId` or `roomId` limits the list |
| `PATCH /v1/mailboxes/{id}` | change the password, username or name |
| `DELETE /v1/mailboxes/{id}` | remove it from Roomtree; the mail stays on the server |

- `POST`, and `PATCH` with a new password, first sign in to the mail server. A wrong password gives `422 mailbox_login_failed` and nothing is saved.
- The adopter's backend can generate a long random password that no person ever sees.
- The typical moment is when an administrator creates an employee's account. The person must already exist in Roomtree; the backend can create them with `PUT /v1/users/{userId}`.

### Events

| Event | Action |
|---|---|
| `room.deleted` | delete the room's mailboxes from Roomtree, with their passwords |
| `user.deleted` | the same for the person's mailboxes |

Mail on the server is never deleted by an event. Only the administrator of the mail server can decide that.

## 6. Passwords

The service has to sign in to the mail server, so it must be able to decrypt the passwords; a one-way hash is not enough.

- They are encrypted with AES-256-GCM from Node's `crypto`, with a new random nonce each time. The mailbox ID is part of the authenticated data, so a value copied to another row does not decrypt.
- The key is in `MAIL_ENCRYPTION_KEYS`, never in the database. A leaked database or backup alone reveals no password.
- To replace the key, the administrator puts the new one first and keeps the old one behind it. The service encrypts with the first and decrypts with any, and re-encrypts old values when it starts.
- No response, log or error contains a password. If a password no longer works, requests get `503 mailbox_unavailable` and the log names the mailbox ID.

**What remains.** Whoever controls the running service and its key can read every mailbox. The documentation says this plainly, and recommends keeping the key apart from the backups. Losing the key means that all passwords have to be set again; no mail is lost.

## 7. API

All of these need the token of a person:

| Endpoint | Action |
|---|---|
| `GET /v1/mailboxes` | the mailboxes that this person can open |
| `GET /v1/mailboxes/{id}/folders` | folders, each with `unread`, `total` and its `role`: `inbox`, `sent`, `trash`, `junk`, `archive` or none |
| `GET /v1/mailboxes/{id}/messages?folder=…` | headers, newest first; `q`, `from`, `since`, `before` and `unread` limit the list |
| `GET /v1/mailboxes/{id}/messages/{messageId}` | the whole message |
| `GET /v1/messages?ids=…` | headers of up to 100 messages by `reference`, from any folder; missing and inaccessible ones are left out |
| `GET …/messages/{messageId}/attachments/{partId}` | the bytes of one attachment |
| `POST …/messages/{messageId}/attachments/{partId}/save` | save it to drive (section 8) |
| `POST /v1/mailboxes/{id}/messages` | send |
| `PATCH …/messages/{messageId}` | `read`, `flagged` or `folder` |
| `DELETE …/messages/{messageId}` | move to the trash; from the trash, delete permanently |

### 7.1 Reading

- `messageId` is an opaque string made of the folder and the IMAP numbers `UIDVALIDITY` and `UID`. Moving a message changes it, and the response to `PATCH` contains the new one. An ID that is no longer valid returns `404 message_not_found`.
- `reference` stays the same when the message is moved, so other services can keep it, for example as `{ "type": "mail.message", "id": "…" }` in a task. It is made of the mailbox and the `Message-ID` header. It is `null` for the rare message whose header is missing or too long for a reference.
- A message contains `text`, `html`, the addresses, the date and the list of attachments with name, type and size.
- Search is done by the mail server. How it treats parts of words and attachments depends on that server.

**HTML from strangers.** A message can contain a script, a form that imitates a login, or an image that reports when it was opened.

- The service returns only the elements, attributes, styles and links on a fixed list. Scripts, forms, frames and event handlers are not on it.
- Remote images are removed, and `hasRemoteImages` says so. The frontend can load the message again with `remoteImages=true` when the person asks for them.
- Images inside the message keep their `cid:` address. The SDK has a helper that loads them as attachments.
- The documentation requires that the frontend displays the HTML in a sandboxed `<iframe>`. Cleaning is the first barrier, not the only one.
- Attachments are served with the same headers as unsafe files in drive: always downloaded, never displayed.

### 7.2 Sending

`POST` takes `to`, `cc`, `bcc`, `subject`, `text`, `html`, `attachments`, and `answers` or `forwards` with the ID of an existing message in the same mailbox.

- The sender is always the address of the mailbox. A request cannot choose another one.
- For an answer, the service sets the headers that keep a conversation together. The frontend writes the text, including any quotation. A forwarded message brings its attachments along.
- After the server accepts the message, the service puts a copy in the folder `sent` and marks the original as answered.
- `clientId` is required, unlike in chat, because an email cannot be taken back. The service saves it before it contacts the mail server. Repeating it never sends a second email; the response shows the state of the first one.

| What happens | Result |
|---|---|
| The server accepts the message | `201`, `state: "sent"` |
| Some recipients are refused | the same, with the list `rejected`; the others get the message |
| It was sent, but the copy could not be saved | the same, with `savedToSent: false` |
| The server refuses the message or all recipients | `422 message_rejected` with its reason; nothing was sent, and the `clientId` can be used again |
| The mail server cannot be reached | `503`; nothing was sent, and the `clientId` can be used again |
| The connection or the replica is lost while the server is confirming | `state: "unknown"` for this and every repeated request; the person checks and decides whether to send it again with a new `clientId` |

Accepted does not mean delivered. If the recipient's server refuses the message later, the usual email about it arrives in the mailbox.

### 7.3 Limits

- `MAX_MESSAGE_BYTES` limits a message with its attachments, after encoding. The default is 25 MB. If the mail server announces a lower limit, that one counts. The error is `422 message_too_large`, and gives the limit.
- Encoding makes attachments about a third larger, so 25 MB holds about 18 MB of files. The documentation says so.
- A message has at most 100 recipients. There is no limit on the number of messages; the mail server has its own.

## 8. Files from drive

`attachments` has the format of section 10 of the drive design:

```json
"attachments": [{ "type": "drive.file", "id": "01a2…" }]
```

**Attaching.** The frontend chooses a file and sends only its ID. Mail loads the file's data from drive with the person's token, checks the total size and streams the content into the message. The file never passes through the browser. A file that is missing or inaccessible gives `422 attachment_unavailable` before anything is sent.

**Real attachments, not links.** Recipients outside the company have no Roomtree account, and links from drive expire after an hour. Files that are too large for an email could be shared with public links one day; that would be a feature of drive.

**Saving.** The request contains `roomId`, and `folderId` once drive has folders. Mail uploads the received attachment to drive as that person. Drive checks that they may add files to the room, and its limits apply. The response contains the ID of the new file.

- Only `drive.file` can be attached. Other types give `422 attachment_unavailable`: an email has to contain bytes, and mail knows only drive.
- Mail always calls `DRIVE_URL`, also for the content, and never follows an address from a response.
- `DRIVE_URL` is optional. Without it, mail works without these two functions.
- An attachment saved to a room is visible to everyone who can read that room. It has not been scanned for viruses.

## 9. Connections to the mail server

- A connection is opened when it is needed, reused by requests for the same mailbox, and closed after a minute without use. Each replica has at most two for a mailbox, because servers limit them.
- When the mail server does not answer for 30 seconds, the result is `503 mail_server_unavailable`.
- Attachments are streamed. A message being displayed is limited by `MAX_MESSAGE_BYTES`.
- TLS with a valid certificate is required, either from the start or through `STARTTLS` before the password is sent. `MAIL_TLS=off` exists only for the example, where the server is on a private Docker network.
- Replicas share nothing but the databases.

## 10. Errors

| Code | Status |
|---|---|
| `mailbox_not_found`, `folder_not_found`, `message_not_found`, `attachment_not_found` | `404` |
| `mailbox_address_taken` | `409` |
| `mailbox_login_failed` | `422` |
| `message_rejected`, `message_too_large`, `attachment_unavailable` | `422` |
| `mail_server_unavailable`, `mailbox_unavailable` | `503` |

Logs contain no addresses, subjects, text, file names or passwords; only IDs, sizes and durations.

## 11. Configuration

In addition to the variables of the foundation:

| Variable | Required | Description |
|---|---|---|
| `IMAP_HOST`, `SMTP_HOST` | yes | the mail server |
| `IMAP_PORT`, `SMTP_PORT` | no | 993 and 465 by default; 143 and 587 use `STARTTLS` |
| `MAIL_ENCRYPTION_KEYS` | yes | one or more 32-byte keys in Base64, separated by commas; the first one encrypts |
| `MAIL_TLS` | no | `required` by default, or `off` |
| `MAX_MESSAGE_BYTES` | no | defaults to 25 MB |
| `DRIVE_URL` | no | address of drive as this service sees it |

At startup the service checks the keys and the databases. It starts even if the mail server is down, and `/health/ready` does not cover that server: otherwise a short outage would take every replica out of service, and nobody would see a useful error.

## 12. Deployment

- The image is `roomtree-mail`, with `roomtree-mail-migrate`, which runs once before the service starts.
- The Compose example gets a mail server that accepts mail only inside its private network and sends nothing to the internet. It starts with two mailboxes, with generated passwords.

**Trial first.** The first task of plan 4A compares docker-mailserver (Postfix and Dovecot) and Stalwart as the server of the example: license, size, starting without questions, a fixed state for tests, and the operations of section 7. The service has no code that is specific to either.

**Backups.** The mail database is small but contains the passwords, encrypted. The messages are backed up with the mail server, by its administrator.

## 13. Documentation and SDK

- `docs/api/mail.yaml` is generated from the route schemas and checked by CI. The website lists it in its API reference.
- The SDK gets `@roomtree/sdk/mail`, with the typed client and the helper for images inside a message.
- The integration guide gets a page about mail: assigning a mailbox when an employee's account is created, displaying HTML safely, sending without duplicates, files from drive, replacing the encryption key, and what a leaked key means.

## 14. Testing

- **Servers:** a real mail server and PostgreSQL in containers, no mocks. A smaller set also runs against the second server of the trial.
- **Access:** another person, an admin of the space, a `viewer` who sends, a removed member, a disabled person, a token of another space, and the server key.
- **Passwords:** none in any response, log or error; a value moved to another row, a wrong key and a replaced key.
- **Sending:** every row of the table in 7.2, with a server that breaks the connection at each step. The same `clientId` many times at once sends one email.
- **Injection:** line breaks in the subject, names, addresses and file names add no headers or recipients.
- **Dangerous HTML:** a collection of known attacks, opened in a real browser, runs nothing and loads nothing from the network.
- **References:** a message is found after it was moved to another folder and to the trash, and never by a person without access to its mailbox.
- **Unusual messages:** old character sets, broken MIME, deep nesting, very many parts, and a message larger than the limit.
- **Drive:** a file the sender cannot read, one deleted while sending, and a room where they are only a `viewer`.
- **End to end:** the definition-of-done scenario runs in CI on Docker Compose.
