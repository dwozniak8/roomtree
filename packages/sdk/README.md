# @roomtree/sdk

A typed client for the HTTP API of Roomtree services. It works in browsers and in Node.js. The
types come from the [OpenAPI documents](https://github.com/roomtree-dev/roomtree/tree/main/docs/api).

## Install

The package is not on npm yet. Until it is, build it from the repository, with Node.js 24 and
pnpm 10:

```console
git clone https://github.com/roomtree-dev/roomtree.git
cd roomtree
pnpm install
pnpm --filter @roomtree/sdk build
cd packages/sdk
pnpm pack
```

`pnpm pack` writes `roomtree-sdk-0.0.0.tgz` there. Install the archive in your application, for
example with `npm install /path/to/roomtree/packages/sdk/roomtree-sdk-0.0.0.tgz`.

## In your frontend

```ts
import { createRoomtree } from '@roomtree/sdk';

const roomtree = createRoomtree({
  baseUrl: 'https://chat.example.com',
  // Your own function, which gets a token from your backend.
  token: () => getRoomtreeToken(),
});

const { data, error } = await roomtree.GET('/v1/rooms');
if (error) console.error(error.code);
else console.log(data.items);
```

`token` is called before every request. Cache the token and renew it shortly before it expires.

A call returns `data` or `error`. It throws when there is no complete, valid response (for example
without a network connection), or when `token` throws. The
[error reference](https://github.com/roomtree-dev/roomtree/blob/main/docs/errors.md) explains every
`error.code`.

When the response did not come from Roomtree, such as a proxy's, or when it is a redirect, the call
returns the error code `unexpected_response`. A redirect usually means that `baseUrl` is wrong, for
example `http` instead of `https`.

### Send and show messages

`@roomtree/sdk/chat` has a client for all routes of the `chat` service, and the types `Message` and
`Attachment`:

```ts
import { createChat } from '@roomtree/sdk/chat';

const chat = createChat({
  baseUrl: 'https://chat.example.com',
  token: () => getRoomtreeToken(),
});

const { data: message, error } = await chat.POST('/v1/rooms/{id}/messages', {
  params: { path: { id: roomId } },
  body: { text: 'The plan', attachments: [{ type: 'drive.file', id: file.id }] },
});
```

The [chat guide](https://github.com/roomtree-dev/roomtree/blob/main/docs/chat.md) explains messages and
attachments.

### Receive messages live

`connectChat` keeps rooms and unread counts up to date over one connection:

```ts
import { connectChat } from '@roomtree/sdk/chat';

const live = connectChat({
  baseUrl: 'https://chat.example.com',
  token: () => getRoomtreeToken(),
  onState: (state, reason) => showConnection(state),
  onUnread: (rooms) => showUnread(rooms),
});

const room = live.openRoom(roomId, {
  onMessages: (messages) => showMessages(messages),
  onClosed: (code) => leaveRoom(code),
});
```

- `onMessages` gets all loaded messages in order: the newest 50, everything that came later, and what
  `room.loadOlder()` has added. `room.hasOlder` tells whether there is more. `loadOlder` throws when it fails.
- When the connection is lost, `onState` gets `disconnected`. The client connects again by itself, after
  random pauses that grow up to 30 seconds, and loads what it has missed. A browser that is online again
  does not wait.
- `token` is called for every request and connection, and about 45 seconds before the token of the
  connection expires. Renew a cached token before its last minute. When `onState` gets the
  reason `invalid_token`, do not use the cached one again. It comes with every refused attempt.
- `stopped` means that the service has refused the user, or that `token` returned the token of another person or
  space (`different_identity`). The client does not try again. When somebody else signs in, call `live.close()` and
  connect again.
- After the database was restored from a backup, the client drops what it had of a room and loads it again.
- `room.close()` and `live.close()` end it. No function is called afterwards.
- An exception in one of your functions is logged with `console.error` and changes nothing else.
- In Node.js 24 it uses the global `WebSocket`. Elsewhere, pass your own as `WebSocket`.

### Upload a file

`@roomtree/sdk/drive` has a client for the `drive` service. It has all of its routes, and
`uploadFile`, which announces a file and sends its content:

```ts
import { createDrive } from '@roomtree/sdk/drive';

const drive = createDrive({
  baseUrl: 'https://drive.example.com',
  token: () => getRoomtreeToken(),
});

const { data, error } = await drive.uploadFile({
  roomId,
  file: input.files[0],
  onProgress: ({ sentBytes, totalBytes }) => showProgress(sentBytes / totalBytes),
});
if (error) console.error(error.code);
else image.src = data.links.inline;
```

- After a lost connection or a temporary error, it repeats the request up to 3 times, with growing
  pauses. A repeated transfer starts from the beginning. Change this with `retries` and
  `retryDelayMs`.
- When the upload fails for good, it deletes the announced file again. If the connection still fails
  after the last repetition, the call throws.
- `signal`, an `AbortSignal`, stops the upload.
- In a browser it sends the content with `XMLHttpRequest`, because `fetch` cannot report progress. Your
  own `fetch` option is then not used for the content. In Node.js, `onProgress` is called only at the
  end.
- An exception in `onProgress` is logged with `console.error` and does not change the upload.

### Upload a directory

`uploadDirectory` sends many files, four at a time, and creates their folders. `filesFromEvent` reads
them from a drop or from an `<input type="file" webkitdirectory>`:

```ts
import { createDrive, filesFromEvent } from '@roomtree/sdk/drive';

element.addEventListener('dragover', (event) => event.preventDefault());
element.addEventListener('drop', async (event) => {
  event.preventDefault();
  // Before any other `await`: afterwards, the browser gives no access to the files.
  const files = await filesFromEvent(event);
  const { failed } = await drive.uploadDirectory({
    roomId,
    files,
    onProgress: ({ sentBytes, totalBytes }) => showProgress(sentBytes / totalBytes),
  });
  for (const { path, error } of failed) console.error(path, error);
});
```

- `uploaded` has the `path`, the `id` and the `data` of each stored file. `data` is `null` in one rare case:
  the file is stored, but the connection failed before its details arrived.
- `failed` has the `file`, its `path` and the `error`: the answer of drive, or an `Error` if there was
  none. Pass `failed` as `files` to try these again.
- A problem of one file, such as its size, does not stop the others. The upload ends early when all others
  would fail too: when access is gone, or when a file has used up its repetitions because nothing
  answered or because drive could not announce it. `failed` then also has the files that were not tried.
- If the connection is lost just after drive has stored a file, and stays lost, the SDK cannot know that
  the file is there. It is then in `failed`, and trying it again stores it a second time.
- `uploadDirectory` does not throw, also when `signal` stops it.
- A dropped file or directory that the browser cannot read is also in `failed`, without a `file`. From an
  `<input>`, browsers leave out such directories without an error.
- `folderId` puts everything into an existing folder. `retries` and `retryDelayMs` work as for one file.
- For files from elsewhere, pass `{ file, path }`, with a path such as `Trip/Beach/sand.txt`.
- `filesFromEvent` leaves out `.DS_Store` and `Thumbs.db`. Browsers leave out empty directories.

The [drive guide](https://github.com/roomtree-dev/roomtree/blob/main/docs/drive.md) explains files,
links and limits.

## Mail

`@roomtree/sdk/mail` has a client for the `mail` service, with all of its routes and `loadImages`:

```ts
import { createMail } from '@roomtree/sdk/mail';

const mail = createMail({ baseUrl: 'https://mail.example.com', token: getToken });

const params = { path: { id: mailboxId, messageId } };
const { data: message } = await mail.GET('/v1/mailboxes/{id}/messages/{messageId}', { params });
const html = message && (await mail.loadImages(message));
```

- `loadImages` returns the `html` of a message with the images that came with it. It loads at most 50
  images of up to 5 MB each, adds at most 25 MB in total, leaves out unusual types, and does not throw.
- **Display the result only in a sandboxed iframe.** The
  [mail guide](https://github.com/roomtree-dev/roomtree/blob/main/docs/mail.md#show-a-message) shows how.
- To send a message, use `mail.POST('/v1/mailboxes/{id}/messages', …)`. Repeating a request with the same
  `clientId` never sends a second email, see
  [the mail guide](https://github.com/roomtree-dev/roomtree/blob/main/docs/mail.md#never-send-twice).
- To download an attachment, add `parseAs: 'blob'` to the options of `GET`. The same works for
  `/v1/files/{id}/content` of `createDrive`.
- Files from drive go into `attachments` of a message, and a received attachment is saved to a room with
  `POST …/attachments/{partId}/save`. See
  [the mail guide](https://github.com/roomtree-dev/roomtree/blob/main/docs/mail.md#files-from-drive).

## Tasks

`@roomtree/sdk/tasks` has a client for the `tasks` service, and the types `Task` and `Attachment`:

```ts
import { createTasks } from '@roomtree/sdk/tasks';

const tasks = createTasks({ baseUrl: 'https://tasks.example.com', token: getToken });

const { data: task } = await tasks.POST('/v1/rooms/{id}/tasks', {
  params: { path: { id: roomId } },
  body: { title: message.text, attachments: [{ type: 'chat.message', id: message.id }] },
});
const { data: mine } = await tasks.GET('/v1/tasks', {
  params: { query: { assigneeId: 'me', state: 'todo' } },
});
```

`attachment` is a list, so one request finds the tasks of all messages on the screen:
``{ attachment: messages.map(({ id }) => `chat.message:${id}`) }``. The
[tasks guide](https://github.com/roomtree-dev/roomtree/blob/main/docs/tasks.md) shows how to open what is
attached.

## In your backend

```ts
const roomtree = createRoomtree({
  baseUrl: 'https://chat.example.com',
  serverKey: process.env.ROOMTREE_SERVER_KEY,
});

const { error } = await roomtree.DELETE('/v1/users/{userId}', {
  params: { path: { userId: 'ada' } },
});
if (error) throw new Error(error.code);
```

HTTP errors do not throw, so always check `error`.

The server key gives full access to every space. Never send it to a browser.

## Changing the API

`src/schema.ts` and the files `src/*-schema.ts` are generated. After changing a route, run `pnpm generate`
in the repository root and commit the result.
