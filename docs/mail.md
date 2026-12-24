# Mail

The `mail` service lets people read the mailboxes of your own mail server in your application. They sign
in only to your application and never see a mailbox password. Sending and organising messages come next.
This page has someone read a message on your computer, then explains what your application has to know.

You need Git, Docker with Compose v2, `curl` and `jq`, and a clone of the repository. The ports 3700 to
3703 and 3710 must be free. CI runs the `sh` blocks on this page, in order.

> [!WARNING]
> Mail comes from strangers. Display its HTML only [as described below](#show-a-message), and tell your
> users that attachments are not scanned for viruses.

## Try it

### 1. Start the example

```sh
docker compose -f examples/compose.yaml up --build --wait
```

Mail listens on `http://localhost:3703`. The example also starts a mail server with a few messages. Only
mail can reach it, and it cannot send anything. Like every Roomtree service, mail also has the common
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

### 5. Nobody else can read it

Ben works in the same space, but the mailbox belongs to Ada:

```sh
BEN=$(curl -fsS "http://localhost:3710/token?user=ben&room=acme&role=admin")

curl -fsS "$MAIL/v1/mailboxes" -H "Authorization: Bearer $BEN" | jq -e '.items | all(.userId != "ada")'
curl -sS "$MAIL/v1/mailboxes/$MAILBOX/folders" -H "Authorization: Bearer $BEN" |
  jq -e '.code == "mailbox_not_found"'
```

### 6. Clean up

```sh
docker compose -f examples/compose.yaml down --volumes
```

## Connect your mail server

Every server with IMAP works. All mailboxes are on the one server that you configure:

| Variable               | Required | Meaning                                                                                    |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------ |
| `IMAP_HOST`            | yes      | its host name, as in its certificate                                                       |
| `IMAP_PORT`            | no       | 993 by default, with TLS from the start; every other port must offer `STARTTLS`            |
| `MAIL_ENCRYPTION_KEYS` | yes      | [the key for the stored passwords](#replace-the-encryption-key): `openssl rand -base64 32` |
| `MAIL_TLS`             | no       | `off` sends passwords unprotected; only for a private network, as in the example           |
| `MAX_MESSAGE_BYTES`    | no       | the largest text of a message that is displayed; 26214400 (25 MB) by default               |

- **The certificate must be valid** for `IMAP_HOST`. If it is from an authority of your own, mount the
  certificate of that authority and set `NODE_EXTRA_CA_CERTS` to its path.
- Mail opens at most two connections for each mailbox and replica, and closes them after a minute without
  use. All of them come from the same addresses, so exempt those from the limits of your mail server
  for connections per address.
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
- The server key assigns mailboxes, but it cannot read them.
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

- `folder` is the `path` of a folder. Names differ between servers, so find the usual ones by `role`.
- Messages are in the order in which they arrived in the folder, the latest first. `date` is what the
  sender claims, and `receivedAt` is what the mail server says.
- `q` searches the whole message, and can be combined with `from`, `since`, `before` and `unread`. The mail
  server searches, so it depends on that server whether parts of words are found.
- Reading a message does not mark it as read.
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
  stop the service. Give a replica 2 GB of memory: with eight
  messages of 25 MB opened at once, it used 1.6 GB, with 30 lists of 200 crafted messages at once 0.7 GB, and
  otherwise about 130 MB.
