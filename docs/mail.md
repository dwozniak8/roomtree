# Mail

The `mail` service lets people read and send email in your application, with the mailboxes of your own mail
server. They sign in only to your application and never see a mailbox password. Files move between email and
[drive](drive.md) in both directions. This page has someone read a message, answer it with a file and save an
attachment on your computer, then explains what your application has to know.

You need Git, Docker with Compose v2, `curl` and `jq`, and a clone of the repository. The ports 3700 to
3704 and 3710 must be free. CI runs the `sh` blocks on this page, in order.

> [!WARNING]
> Mail comes from strangers. Display its HTML only [as described below](#show-a-message), and tell your
> users that attachments are not scanned for viruses.

## Try it

### 1. Start the example

```sh
docker compose -f examples/compose.yaml up --build --wait
```

Mail listens on `http://localhost:3703`. The example also starts a mail server with a few messages. Only
mail can reach it, and it delivers only to its own mailboxes, never to the internet. Like every Roomtree service, mail also has the common
routes for rooms and members.

### 2. Assign a mailbox

Your backend does this once, for example when you create the account of an employee. It needs the
[server key](integration.md#server-key-optional) and the password of the mailbox. The example has generated
both:

```sh
MAIL=http://localhost:3703
secret() {
  docker compose -f examples/compose.yaml exec -T mail-server cat /credentials/backend | sed -n "s/^$1=//p"
}
KEY=$(secret SERVER_KEY)
PASSWORD=$(secret OFFICE_PASSWORD)

ADA=$(curl -fsS "http://localhost:3710/token?user=ada&room=acme&role=member")
SPACE=$(curl -fsS "$MAIL/v1/me" -H "Authorization: Bearer $ADA" | jq -er .room.id)

MAILBOX=$(jq -n --arg space "$SPACE" --arg password "$PASSWORD" \
  '{spaceId: $space, userId: "ada", address: "office@example.test", password: $password}' |
  curl -fsS "$MAIL/v1/mailboxes" -H "X-Roomtree-Key: $KEY" -H "Content-Type: application/json" -d @- |
  jq -er .id)
```

Mail signs in to the mail server first, so a wrong password is not saved.

### 3. Read a message

From here on, Ada needs only her token. She lists the folders and the messages of one:

```sh
curl -fsS "$MAIL/v1/mailboxes/$MAILBOX/folders" -H "Authorization: Bearer $ADA" |
  jq -e '.items[] | select(.role == "inbox") | {path, unread, total}'

MESSAGES=$(curl -fsS -G "$MAIL/v1/mailboxes/$MAILBOX/messages" -d folder=INBOX -d q=contract \
  -H "Authorization: Bearer $ADA")
MESSAGE=$(echo "$MESSAGES" | jq -er '.items[0].id')

curl -fsS "$MAIL/v1/mailboxes/$MAILBOX/messages/$MESSAGE" -H "Authorization: Bearer $ADA" |
  jq -e '{subject, html, hasRemoteImages, attachments}'
```

The original contains a script and an image that reports its reader. Both are gone from `html`.

### 4. Download the attachment

```sh
curl -fsS "$MAIL/v1/mailboxes/$MAILBOX/messages/$MESSAGE/attachments/2" \
  -H "Authorization: Bearer $ADA" | grep "Signed by Nora"
```

### 5. Save it to a room

Everyone who can read the room then finds the attachment in [drive](drive.md):

```sh
DRIVE=http://localhost:3702
ROOM=$(curl -fsS "$DRIVE/v1/rooms/$SPACE/children" -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" -d '{"name": "Contracts"}' | jq -er .id)

FILE=$(jq -n --arg room "$ROOM" '{roomId: $room}' |
  curl -fsS "$MAIL/v1/mailboxes/$MAILBOX/messages/$MESSAGE/attachments/2/save" \
    -H "Authorization: Bearer $ADA" -H "Content-Type: application/json" -d @- |
  jq -e 'select(.type == "drive.file")')

curl -fsS "$DRIVE/v1/rooms/$ROOM/files" -H "Authorization: Bearer $ADA" |
  jq -e '.items[0] | {name, size, uploaderId}'
```

### 6. Answer it with a file

Ada attaches a file of the room. She sends only its ID; here it is the one that she has just saved. `clientId`
makes sure that the email is sent only once, even if the request is repeated:

```sh
ANSWER=$(jq -n --arg answers "$MESSAGE" --argjson file "$FILE" '{
  clientId: "ada-1", answers: $answers, subject: "Re: The contract", text: "Thank you, I agree.",
  to: [{address: "general@example.test"}, {address: "nora@example.org"}], attachments: [$file]
}')
for attempt in first second; do
  curl -fsS "$MAIL/v1/mailboxes/$MAILBOX/messages" -H "Authorization: Bearer $ADA" \
    -H "Content-Type: application/json" -d "$ANSWER" | jq -e 'select(.state == "sent" and .savedToSent)'
done
```

`rejected` has the second recipient, because this mail server does not send to the internet. The first one got
the message. The original is now marked as answered, and the copy in the folder `Sent` has the file:

```sh
curl -fsS "$MAIL/v1/mailboxes/$MAILBOX/messages/$MESSAGE" -H "Authorization: Bearer $ADA" | jq -e .answered

SENT=$(curl -fsS -G "$MAIL/v1/mailboxes/$MAILBOX/messages" -d folder=Sent -H "Authorization: Bearer $ADA" |
  jq -er '.items[0].id')
curl -fsS "$MAIL/v1/mailboxes/$MAILBOX/messages/$SENT/attachments/2" -H "Authorization: Bearer $ADA" |
  grep "Signed by Nora"
```

### 7. Move it to the trash

```sh
curl -fsS -X DELETE "$MAIL/v1/mailboxes/$MAILBOX/messages/$MESSAGE" -H "Authorization: Bearer $ADA"
curl -fsS -G "$MAIL/v1/mailboxes/$MAILBOX/messages" -d folder=Trash -H "Authorization: Bearer $ADA" |
  jq -e '.items[0].subject'
```

### 8. Nobody else can read it

Ben works in the same space, but the mailbox belongs to Ada:

```sh
BEN=$(curl -fsS "http://localhost:3710/token?user=ben&room=acme&role=admin")

curl -fsS "$MAIL/v1/mailboxes" -H "Authorization: Bearer $BEN" | jq -e '.items | all(.userId != "ada")'
curl -sS "$MAIL/v1/mailboxes/$MAILBOX/folders" -H "Authorization: Bearer $BEN" |
  jq -e '.code == "mailbox_not_found"'
curl -sS -X POST "$MAIL/v1/mailboxes/$MAILBOX/messages/$SENT/attachments/2/save" \
  -H "Authorization: Bearer $BEN" -H "Content-Type: application/json" -d "{\"roomId\": \"$ROOM\"}" |
  jq -e '.code == "mailbox_not_found"'
```

### 9. Clean up

```sh
docker compose -f examples/compose.yaml down --volumes
```

## Connect your mail server

Every server with IMAP and SMTP works. All mailboxes are on the one server that you configure:

| Variable               | Required | Meaning                                                                                               |
| ---------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `IMAP_HOST`            | yes      | its host name for reading, as in its certificate                                                      |
| `IMAP_PORT`            | no       | 993 by default, with TLS from the start; every other port must offer `STARTTLS`                       |
| `SMTP_HOST`            | yes      | its host name for sending, often the same                                                             |
| `SMTP_PORT`            | no       | 465 by default, with TLS from the start; every other port, such as 587, must offer `STARTTLS`         |
| `MAIL_ENCRYPTION_KEYS` | yes      | [the key for the stored passwords](#replace-the-encryption-key): `openssl rand -base64 32`            |
| `MAIL_TLS`             | no       | `off` sends passwords unprotected; only for a private network, as in the example                      |
| `MAX_MESSAGE_BYTES`    | no       | the largest message that is sent, and the largest text that is displayed; 26214400 (25 MB) by default |
| `DRIVE_URL`            | no       | the address of [drive](#files-from-drive) as this service sees it, such as `http://drive:3000`        |

- **The certificate must be valid** for `IMAP_HOST` and `SMTP_HOST`. If it is from an authority of your own, mount the
  certificate of that authority and set `NODE_EXTRA_CA_CERTS` to its path.
- Mail opens at most two connections for each mailbox and replica, and closes them after a minute without
  use. All of them come from the same addresses, so exempt those from the limits of your mail server
  for connections per address.
- Mail signs in for sending with the username and password of the mailbox. Use the port on which your mail server
  expects its own users, not port 25.
- **Let your mail server check the sender.** Roomtree always sends from the address of the mailbox, and your server
  can enforce that each account does. It also signs the messages (DKIM) and limits how many are sent.
- **The server must be able to search the `Message-ID` header.** Otherwise `GET /v1/messages` does not find
  messages again. Dovecot always can. In Stalwart, add `headers` to the indexed email fields.
- Servers that accept only OAuth, such as Gmail and Microsoft 365, do not work yet.
- While the mail server is down, mail starts and stays ready, and requests give
  [`mail_server_unavailable`](errors.md#mail_server_unavailable).

Our tests run against docker-mailserver 17.0.0, with Dovecot, and a smaller set against Stalwart 1.3.2.

## Mailboxes

The [OpenAPI document](api/mail.yaml) describes every route and field. Your backend assigns mailboxes with
the server key:

| You want to                     | Do this                     |
| ------------------------------- | --------------------------- |
| assign a mailbox                | `POST /v1/mailboxes`        |
| list all assigned mailboxes     | `GET /v1/mailboxes`         |
| change its password or its name | `PATCH /v1/mailboxes/{id}`  |
| remove it from Roomtree         | `DELETE /v1/mailboxes/{id}` |

- Create the mailbox on your mail server first, with a long random password that nobody sees. Mail
  cannot create it.
- **A mailbox belongs to one person or to one room.** With `userId`, only that person can open it, not
  even an admin of the space. With `roomId`, everyone who can read the room can.
- The person must exist in Roomtree and have a role in at least one room of the space. See
  [how to add someone before their first visit](integration.md#add-someone-before-their-first-visit).
- An address can be assigned once in the whole installation.
- In the mailbox of a room, a `viewer` only reads. Sending, marking, moving and deleting need the role `member`.
  Everyone shares one state: what one person has read is read for all.
- The server key assigns mailboxes, but it cannot read them or send from them.
- When a person or a room is deleted, their mailboxes are removed from Roomtree. **Mail on your mail server
  is never deleted.**
- To take a mailbox away from someone who leaves, block the person or delete the mailbox. Their password
  still works on the mail server, so change it there too if anybody knows it.

## Read messages

| You want to                               | Do this                                                            |
| ----------------------------------------- | ------------------------------------------------------------------ |
| list the mailboxes that a person can open | `GET /v1/mailboxes`                                                |
| list the folders of one                   | `GET /v1/mailboxes/{id}/folders`                                   |
| list or search the messages of a folder   | `GET /v1/mailboxes/{id}/messages?folder=…`                         |
| load a message                            | `GET /v1/mailboxes/{id}/messages/{messageId}`                      |
| download an attachment                    | `GET /v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}` |
| find messages again by `reference`        | `GET /v1/messages?ids=a,b,c`                                       |

- `folder` is the `path` of a folder. Names differ between servers, so find the usual ones by `role`. If your mail
  server marks no folders, mail recognises usual names, but only at the top or directly below the inbox.
- Messages are in the order in which they arrived in the folder, the latest first. `date` is what the
  sender claims, and `receivedAt` is what the mail server says.
- `q` searches the whole message, and can be combined with `from`, `since`, `before` and `unread`. The mail
  server searches, so it depends on that server whether parts of words are found.
- Reading a message does not mark it as read. [Mark it](#organise-messages) when the person has seen it.
- Messages that another program has marked for deletion are left out. A page can therefore have fewer
  messages than `limit` and still have a `nextCursor`, and `total` of a folder can be higher.
- **`id` changes when a message is moved.** An old one gives
  [`message_not_found`](errors.md#message_not_found). To keep a message, for example in a task, store its
  `reference`: `GET /v1/messages` finds it in any folder, also in the trash. It is `null` for the rare
  message without a usable `Message-ID`.
- In the answer of `GET /v1/messages`, `unavailable` has the references whose mailbox cannot be read at the
  moment, or that were not found while one of its folders could not be opened. Any other missing one was
  deleted, or this person has no access. If several messages have the
  same `Message-ID`, the first to arrive counts.
- References can be long. Ask for up to 100 at once, and for fewer if they do not fit into an address of
  16 KB.
- The name and address of a sender are only a claim, as in every email.
- Each address field has at most 100 people, and fewer if their names and addresses have more than 10,000
  characters together. A name has at most 255 characters and a subject 1,000. Mail reads the first 64 KB of a
  header. `incomplete` names the fields that are longer, or that may
  be, for example `["to"]`. Show "and more" next to those.
- A download checks every 10 seconds whether the person can still open the mailbox, and breaks off when they
  cannot. Until then, and for what is already on its way, it continues.

## Show a message

A message has `text`, `html` or both. Mail removes scripts, forms, frames, dangerous links and unknown
styles from `html`. That is the first barrier. **Always add the second one: a sandboxed iframe.**

```js
import { createMail } from '@roomtree/sdk/mail';

const mail = createMail({ baseUrl: 'https://mail.example.com', token: getToken });
const { data: message } = await mail.GET('/v1/mailboxes/{id}/messages/{messageId}', {
  params: { path: { id, messageId } },
});

const frame = document.createElement('iframe');
// Never add allow-scripts or allow-same-origin.
frame.sandbox = 'allow-popups allow-popups-to-escape-sandbox';
frame.srcdoc = `<!doctype html><meta charset="utf-8">${await mail.loadImages(message)}`;
```

- **Never put `html` into your page itself,** for example with `innerHTML`. It could cover your page and
  imitate it.
- `loadImages` of the SDK puts the images that came with the message into the HTML. They then work in the
  iframe, which cannot load them itself. It loads at most 50 images of up to 5 MB each, and adds at most
  25 MB in total, where an image that appears twice counts twice. The rest stays out.
- Images from the internet tell the sender who has read the message and when, so mail removes them, and
  `hasRemoteImages` is `true`. Offer a button that loads the message again with `remoteImages=true`.
  Only `<img src>` counts. CSS backgrounds, the `background` attribute, `srcset` and video posters are always
  removed, also with `remoteImages=true`, and do not set `hasRemoteImages`.
- If your page has a Content Security Policy, it also applies to the iframe. Allow
  `style-src-attr 'unsafe-inline'` for the styles, and `data:` in `img-src` for the images.
- Without `html`, show `text` as text.
- A text above `MAX_MESSAGE_BYTES`, one that takes too long to prepare, or more than 1,000 attachments give
  [`message_too_large`](errors.md#message_too_large).

An attachment is always sent as a download, and its `name` and `type` are what the sender claims. The
request needs the token, so load it with `fetch` or the SDK and save the result. Never open it in your page.

## Send a message

```js
const { data: sent, error } = await mail.POST('/v1/mailboxes/{id}/messages', {
  params: { path: { id } },
  body: {
    clientId,
    to: [{ name: 'Nora', address: 'nora@example.com' }],
    subject: 'Re: The contract',
    text: 'Thank you, I agree.',
    answers: messageId,
  },
});
```

- The sender is always the address of the mailbox, with its `name`. `to`, `cc` and `bcc` have at most 100
  recipients together. Nobody sees those in `bcc`, but the copy in the folder with the role `sent` has them.
- `answers` or `forwards` is the ID of a message in the same mailbox. An answer keeps the conversation together,
  and the original is marked as answered. You write the subject, the recipients and the text, with any
  quotation. A forwarded message brings its attachments along.
- To quote a message, use `html` as the API returns it, not the result of `loadImages`. Images that came with the
  original are then sent along, if your text shows them.
- `html` is cleaned with the same list as received messages, so a quoted stranger cannot hide anything in it. Images
  as `data:` addresses are removed. Send `text` too, for programs that show no HTML.
- `attachments` takes [files from drive](#files-from-drive). Files cannot be sent in the request itself.

### Never send twice

Nobody can take an email back, so `clientId` is required. **Create it when the person starts to write, and keep it
until you know the result.** Repeating the same request with it never sends a second email.

| You get                                          | What happened                                                                       |
| ------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `state: "sent"`                                  | the mail server has accepted the message, except for the recipients in `rejected`   |
| `state: "sending"`                               | an earlier request is still sending it; repeat the request after some seconds       |
| `state: "unknown"`                               | the connection was lost while the server was confirming: it was sent, or it was not |
| [`message_rejected`](errors.md#message_rejected) | the mail server refused it, and nothing was sent                                    |
| any other error                                  | this request sent nothing                                                           |
| no answer                                        | repeat the request                                                                  |

- After an error, the `clientId` can be used again, also for a corrected message. Only if an earlier request with it
  got no answer, an error of a later one, such as [`service_unavailable`](errors.md#service_unavailable), does not say
  what happened to the first: repeat the same request until you get a `state`.
- **`unknown` stays `unknown`.** Tell the person to look for an answer or to ask the recipient. If they decide to send
  it again, use a new `clientId`. The same happens when a replica is stopped while it is sending; until about
  six minutes have passed, the state is then `sending`.
- `savedToSent` is `false` when the message was sent, but its copy could not be saved, for example because no
  folder has the role `sent`.
- The same `clientId` with a different content gives [`client_id_conflict`](errors.md#client_id_conflict). It counts
  for one person in one mailbox, and is forgotten after 30 days.
- Accepted does not mean delivered. If the server of a recipient refuses the message later, the usual email about it
  arrives in the mailbox.
- A slow mail server can take more than a minute to accept a message. Give your proxy a longer limit, or repeat the
  request.
- `MAX_MESSAGE_BYTES`, or a lower limit of the mail server, counts after encoding, which makes attachments a third
  larger: 25 MB have room for about 18 MB of files.

## Files from drive

Set `DRIVE_URL`, and files move between email and [drive](drive.md) without passing through the browser. Mail
calls the same API as your application, with the token of the person who makes the request. So drive decides
what they can load and where they can save. Both services need the same `CORE_DATABASE_URL` and the same settings
for tokens.

**Attach a file.** Your page lists the files with drive, and sends only the reference of each chosen one:

```js
const { data: sent } = await mail.POST('/v1/mailboxes/{id}/messages', {
  params: { path: { id } },
  body: { clientId, to, subject, text, attachments: [{ type: 'drive.file', id: file.id }] },
});
```

**Save a received attachment.** The person needs the role `member` in the room:

```js
const { data: file } = await mail.POST(
  '/v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}/save',
  { params: { path: { id, messageId, partId } }, body: { roomId, folderId } },
);
```

- An email gets a copy of the content, not a link. Whoever receives it needs no account, and later changes to the
  file in drive change nothing for them.
- An email can have up to 20 files, next to those that a forwarded message brings along. All of them count for
  `MAX_MESSAGE_BYTES`.
- A file that is missing, not accessible or not completely uploaded gives
  [`attachment_unavailable`](errors.md#attachment_unavailable) before anything is sent. Mail also compares the
  checksum of what it has loaded, so an incomplete file is never sent.
- `attachments` belongs to the content of a message: with other files, the same `clientId` gives
  [`client_id_conflict`](errors.md#client_id_conflict).
- The answer to saving is a reference to the new file. You can use it as it is in `attachments` of an email or of
  a [chat message](chat.md#attachments).
- **Saving twice makes two files,** like uploading twice. Disable the button while the request is running.
- The limits of drive apply, with its errors, such as [`file_too_large`](errors.md#file_too_large),
  [`space_full`](errors.md#space_full) and [`insufficient_role`](errors.md#insufficient_role).
- If saving fails, mail removes the file again. When it cannot reach drive for that, the file can stay, and the log
  of mail says `file_not_removed` or `file_may_be_left`. Drive removes a file without its content after a day.
- **Everyone who can read the room can load a saved attachment.** It has not been scanned for viruses.
- While drive is down, both functions give [`drive_unavailable`](errors.md#drive_unavailable), and the rest of mail
  works. Without `DRIVE_URL`, they give [`drive_not_connected`](errors.md#drive_not_connected).
- `DRIVE_URL` must be the final address: mail follows no redirect, because the token would go along. Use `https`
  unless the network between the two services is private.

## Organise messages

| You want to             | Do this                                                                  |
| ----------------------- | ------------------------------------------------------------------------ |
| mark as read or flagged | `PATCH /v1/mailboxes/{id}/messages/{messageId}` with `read` or `flagged` |
| move to another folder  | the same with `folder`, the `path` of a folder                           |
| move to the trash       | `DELETE /v1/mailboxes/{id}/messages/{messageId}`                         |
| delete for good         | the same for a message in the folder with the role `trash`               |

- The answer to `PATCH` has the message with its new `id`. It is `null` in the rare case that the mail server moved the
  message, but does not say where it is; then load the list.
- Deleting with an old ID never deletes for good, because the ID of a message in the trash is a different one. Ask
  before you delete something from the trash.
- A mailbox without a folder with the role `trash` gives [`folder_not_found`](errors.md#folder_not_found), and nothing
  is deleted.
- Some old mail servers can neither move nor delete a single message. Mail then only marks the original for deletion
  and hides it. The server removes it when another program cleans up the folder.

## Replace the encryption key

Mail has to sign in to your mail server, so it stores the passwords in a form that it can decrypt.
`MAIL_ENCRYPTION_KEYS` is not in the database: a leaked database or backup alone reveals no password. Keep the
key in your secret store, apart from the backups.

With several replicas, replace it in three steps, so that each of them can always read every password:

1. Add the new key behind the old one, separated by a comma. Restart every replica.
2. Put the new key first. Restart every replica. Mail now encrypts all passwords again with it.
3. After an hour, remove the old key, unless the log says that a password cannot be decrypted. Restart every
   replica.

**If the key leaks,** whoever also has the database can read every mailbox. Replace the key, and then every
password: on the mail server, and with `PATCH /v1/mailboxes/{id}`. **If you lose the key,** set every password
again in the same way. No mail is lost.

Whoever controls the running service can read every mailbox. Protect it like your mail server.

## Run it

[The README of the service](../apps/mail/README.md) describes its image and backups.

- Mail keeps no copy of a message. Each request asks the mail server, so its speed is what your users
  feel. In a folder with 100,000 messages on docker-mailserver, a page of 50 took about 0.1 seconds and a search in
  the text 1.5 seconds, on an Apple M3.
- Messages are prepared in separate threads with limits for time and memory, because a crafted one must not
  stop the service. Give a replica 2 GB of memory. With eight messages of 25 MB opened at once, it used up to 1.8 GB,
  also while 24 messages with 18 MB of files each were sent and 24 such attachments saved. With 30 lists of 200
  crafted messages at once it used 0.7 GB, and otherwise about 150 MB.
- A replica sends or saves four large messages or attachments at once, and at most two for one mailbox. Others wait up
  to 30 seconds and then get [`service_unavailable`](errors.md#service_unavailable).
