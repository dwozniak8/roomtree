# Drive

The `drive` service adds files to your rooms: uploading, showing, downloading and deleting them, with a
storage limit. This page has two people share files on your computer, then explains what your
application has to know.

You need Git, Docker with Compose v2, `curl` and `jq`, and a clone of the repository. The ports 3700
to 3704 and 3710 must be free. CI runs the `sh` blocks on this page, in order.

> [!WARNING]
> Drive does not scan files for viruses, and a deleted file cannot be restored. Tell your users both.

## Try it

### 1. Start the example

```sh
docker compose -f examples/compose.yaml up --build --wait
```

Drive listens on `http://localhost:3702`. It keeps the files in a storage container, Versity Gateway,
which only drive can reach. Like every Roomtree service, drive also has the common routes for rooms and
members.

### 2. Prepare a private room

Ada creates a private room and adds Ben, who may only read:

```sh
DRIVE=http://localhost:3702
ADA=$(curl -fsS "http://localhost:3710/token?user=ada&room=acme&role=member")
BEN=$(curl -fsS "http://localhost:3710/token?user=ben&room=acme&role=member")

# Ben exists in Roomtree from his first request.
curl -fsS "$DRIVE/v1/me" -H "Authorization: Bearer $BEN" | jq

SPACE=$(curl -fsS "$DRIVE/v1/me" -H "Authorization: Bearer $ADA" | jq -er .room.id)
ROOM=$(curl -fsS "$DRIVE/v1/rooms/$SPACE/children" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d '{"name": "Photos", "isPrivate": true, "members": [{"userId": "ben", "role": "viewer"}]}' |
  jq -er .id)
```

### 3. Upload a file

An upload takes two requests. The first announces the file, and the second sends its content:

```sh
echo "Hello from Ada" > hello.txt

FILE=$(curl -fsS "$DRIVE/v1/rooms/$ROOM/files" \
  -H "Authorization: Bearer $ADA" \
  -H "Content-Type: application/json" \
  -d "{\"name\": \"hello.txt\", \"size\": $(wc -c < hello.txt), \"contentType\": \"text/plain\"}" |
  jq -er .id)

curl -fsS -T hello.txt "$DRIVE/v1/files/$FILE/content" -H "Authorization: Bearer $ADA" | jq
```

### 4. Download it

Ben finds the file in the room. Its link works without a token, so a browser can use it:

```sh
LINK=$(curl -fsS "$DRIVE/v1/rooms/$ROOM/files" -H "Authorization: Bearer $BEN" |
  jq -er '.items[0].links.download')

curl -fsS "$LINK" | diff - hello.txt
```

### 5. Upload a directory

A file can also name the folders it belongs to. Drive creates the missing ones:

```sh
mkdir -p Trip/Beach
echo "Sand" > Trip/Beach/sand.txt
echo "Plan" > Trip/plan.txt

find Trip -type f | while read -r FILE_PATH; do
  ID=$(jq -n --arg path "$FILE_PATH" --argjson size "$(wc -c < "$FILE_PATH")" \
    '($path | split("/")) as $parts | {name: $parts[-1], folderPath: $parts[:-1], size: $size}' |
    curl -fsS "$DRIVE/v1/rooms/$ROOM/files" \
      -H "Authorization: Bearer $ADA" -H "Content-Type: application/json" -d @- |
    jq -er .id)
  curl -fsS -T "$FILE_PATH" "$DRIVE/v1/files/$ID/content" -H "Authorization: Bearer $ADA" | jq -r .name
done
```

Ben browses the folders and downloads a file from one of them:

```sh
FOLDER=$(curl -fsS "$DRIVE/v1/rooms/$ROOM/folders" -H "Authorization: Bearer $BEN" |
  jq -er '.items[] | select(.name == "Beach") | .id')

SAND=$(curl -fsS "$DRIVE/v1/rooms/$ROOM/files?folderId=$FOLDER" -H "Authorization: Bearer $BEN" |
  jq -er '.items[0].links.download')

curl -fsS "$SAND" | diff - Trip/Beach/sand.txt
```

### 6. Take the access away

Ada removes Ben from the room. The links that he already has stop working at once:

```sh
curl -fsS -X DELETE "$DRIVE/v1/rooms/$ROOM/members/ben" -H "Authorization: Bearer $ADA"

curl -sS "$LINK" | jq -e '.code == "file_not_found"'
curl -sS "$SAND" | jq -e '.code == "file_not_found"'
```

### 7. Clean up

```sh
rm -r hello.txt Trip
docker compose -f examples/compose.yaml down --volumes
```

## Files

The [OpenAPI document](api/drive.yaml) describes every route and field.

| You want to                                | Do this                      | Who                                       |
| ------------------------------------------ | ---------------------------- | ----------------------------------------- |
| list the files of a room                   | `GET /v1/rooms/{id}/files`   | `viewer`                                  |
| announce a file                            | `POST /v1/rooms/{id}/files`  | `member`                                  |
| send its content                           | `PUT /v1/files/{id}/content` | its uploader, if still a `member`         |
| load one file                              | `GET /v1/files/{id}`         | `viewer`                                  |
| load up to 100 files by ID                 | `GET /v1/files?ids=a,b,c`    | `viewer`                                  |
| rename or move it, or replace its metadata | `PATCH /v1/files/{id}`       | its uploader as a `member`, or an `admin` |
| delete it                                  | `DELETE /v1/files/{id}`      | its uploader as a `member`, or an `admin` |
| read the used space                        | `GET /v1/spaces/{id}/usage`  | the server key                            |

Your backend can do all of this with the [server key](integration.md#server-key-optional).

- A file belongs to one room, and everyone who can read the room can read the file. For files with other
  permissions, create a private child room.
- The list has only uploaded files, the latest announced first. Names are not unique.
- `GET /v1/rooms/{id}/files` lists all files of the room. With `folderId` it lists only those directly in
  that folder, and with `folderId=root` only those in no folder.
- `GET /v1/files?ids=…` leaves out files that are missing or not accessible, without saying which.
- **`contentType`** is what the uploader claims. Drive does not check it.
- **`metadata`** is a JSON object of your own, up to 16 KB. Any uploader can put anything in it, so do
  not trust it.
- **`uploaderId`** is an ID without a profile. It is `null` for a file of the server key, and it stays
  after the person has left or was deleted.
- The content of a file never changes. For new content, upload a new file.

**Deleting is permanent.** There is no trash and there are no versions. Deleting a folder or a room
deletes everything in it. Your backups can still contain them.

## Folders

Folders organise the files of one room. **They have no permissions:** whoever can read the room sees all
of its folders. For a part with other permissions, create a private child room.

| You want to                    | Do this                       | Who                                                     |
| ------------------------------ | ----------------------------- | ------------------------------------------------------- |
| list the folders of a room     | `GET /v1/rooms/{id}/folders`  | `viewer`                                                |
| create one                     | `POST /v1/rooms/{id}/folders` | `member`                                                |
| rename or move it              | `PATCH /v1/folders/{id}`      | its creator as a `member`, or an `admin`                |
| delete it and everything in it | `DELETE /v1/folders/{id}`     | a `member` if all files in it are theirs, or an `admin` |

- The list has the folders of every level, page by page, each with its `parentId`. Load all pages, then
  build the tree. A folder can come before the one it is in.
- Names are unique within a parent and are compared exactly: `Photos` and `photos` are two folders.
- Folders can be 32 levels deep.
- `parentId` in a `PATCH` moves a folder, and `folderId` moves a file. `null` stands for the top of the
  room. Nothing can move to another room.
- If a folder contains someone else's file, a `member` cannot delete it, even while that file is still
  being uploaded. The error is [`not_file_uploader`](errors.md#not_file_uploader).

## Upload

In a frontend, use [`uploadFile` of the SDK](../packages/sdk/README.md#upload-a-file). It shows progress
and repeats after a failure. If you write your own:

1. `POST /v1/rooms/{id}/files` with `name` and `size` in bytes, and `folderId` for a file in a folder.
   An error such as
   [`space_full`](errors.md#space_full) comes here, before anything is sent. If you add `sha256`, drive
   refuses content that differs.
2. `PUT /v1/files/{id}/content` with the raw bytes as the body, not as a form. The file is visible to
   others only when this request has succeeded.

| The `PUT` ends with                                        | What to do                                      |
| ---------------------------------------------------------- | ----------------------------------------------- |
| no answer, or `503`                                        | repeat it; it starts from the beginning         |
| [`file_already_uploaded`](errors.md#file_already_uploaded) | nothing: an earlier attempt succeeded           |
| [`size_mismatch`](errors.md#size_mismatch)                 | announce the file again with its real size      |
| [`checksum_mismatch`](errors.md#checksum_mismatch)         | repeat it; the content was damaged on the way   |
| [`file_not_found`](errors.md#file_not_found)               | stop: the file, the room or your access is gone |

- Drive ends an upload when no bytes arrive for a minute, or after an hour.
- An announced file without content is deleted after 24 hours. Until then its size counts towards the
  limit of the space, so delete it if you give up.
- An interrupted upload cannot be continued, only repeated.

### A whole directory

[`uploadDirectory` of the SDK](../packages/sdk/README.md#upload-a-directory) takes a chosen or dropped
directory. There is no special request for it: every file is uploaded as above, with its folders in
`folderPath`, such as `["Trip", "Beach"]`. They start at `folderId`, or at the top of the room.

- `POST` finds these folders and creates the missing ones, so the files can come in any order and at the
  same time.
- A directory whose name exists already is added to that folder. Nothing is replaced, so uploading it
  twice gives every file twice.
- If some files fail, the others stay. Repeat only the failed ones.
- Browsers leave out empty directories.

## Show and download files

Every uploaded file in a response has `links`:

| Field       | Use it for                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------ |
| `inline`    | `<img src>`, `<video src>` or `<audio src>`; `null` for types that are not safe to display |
| `download`  | `<a href>`, which saves the file under its name                                            |
| `expiresAt` | one hour after the response                                                                |

- Displayed are PNG, JPEG, GIF, WebP and AVIF images, plain text, and the common types of audio and
  video. Everything else is only downloaded, including HTML, SVG and PDF: such files can contain scripts.
  To show a PDF, load it with `fetch` and render it with a viewer of your own.
- **A link works for whoever has it**, as long as the person it was created for has access. Drive checks
  that access again on every use, so a link stops working as soon as the person loses it. Do not store
  or log links.
- After an hour a link gives [`invalid_link`](errors.md#invalid_link). Load the file again, for example
  with `GET /v1/files?ids=…`, and use the new links. This also happens to a video that is paused for
  long.
- Drive ends a download when nothing moves for a few minutes, also because the client has stopped reading.
  The rest can be loaded with a `Range` request, as browsers do for a video.
- A link that the server key gets names no person. It works until it expires or the file is deleted, so
  be careful whom you give it to.
- **A program that has a token needs no link.** `GET /v1/files/{id}/content` gives the content to whoever
  has access to the file, always as a download. The `mail` service uses it to
  [attach files to emails](mail.md#files-from-drive).
- Every response has new links, and a browser caches by address. Keep the file objects you have loaded
  until their links expire, instead of loading them again for every view.

Drive shows images in their original size and creates no thumbnails. If your users upload large photos,
you can run an image proxy next to drive.

## Files in chat messages

A message of the [`chat` service](chat.md#attachments) can point to files:

1. Upload the file to the room of the message.
2. Send the message with `"attachments": [{ "type": "drive.file", "id": "…" }]`.
3. For the messages on the screen, load all of their files at once with `GET /v1/files?ids=…`, using the
   token of the reader.

A file belongs to its own room, not to the message. A reader without access to that room does not get the
file, even if they can read the message: show it as unavailable. [Step 6 of the chat
guide](chat.md#6-attach-a-file) tries this out.

## Limits

| Variable          | Limits                                   | Default            |
| ----------------- | ---------------------------------------- | ------------------ |
| `MAX_FILE_BYTES`  | the size of one file                     | 104857600 (100 MB) |
| `MAX_SPACE_BYTES` | the total size of the files in one space | no limit           |

`MAX_FILE_BYTES` can be at most 5368709120 (5 GB). Lowering a limit deletes nothing and only stops new
uploads. Both are the same for every space. For a limit per customer, have your backend read
`GET /v1/spaces/{id}/usage`.

## Run it

[The README of the service](../apps/drive/README.md) describes its image, its variables, the storage and
backups. Two things matter for the safety of your users:

- **Give drive its own host name**, such as `drive.example.com`. Do not serve it under a path of your
  frontend: files come from other users, and should not share an address with your application.
- **Keep links out of the logs of your proxy.** Whoever reads such a log can open the files for up to an
  hour.

With nginx:

```nginx
server {
  server_name drive.example.com;
  # Also set up TLS here.

  # At least MAX_FILE_BYTES.
  client_max_body_size 100m;

  location / {
    proxy_pass http://drive:3000;
    proxy_http_version 1.1;
    # Pass the content on at once, instead of storing it on the disk of the proxy first.
    proxy_request_buffering off;
    proxy_buffering off;
  }

  location /v1/content/ {
    proxy_pass http://drive:3000;
    proxy_http_version 1.1;
    proxy_buffering off;
    # The address contains the link, and nginx also writes it to the error log, for example while
    # drive cannot be reached. Such errors still appear for the other addresses.
    access_log off;
    error_log /dev/null emerg;
  }
}
```

Drive passes content on without keeping it in memory or on its disk. On an Apple M3, one replica with 50
transfers of 1 GB at once used at most 353 MB of memory, 161 MB of them before the first transfer. It
received about 990 MB and sent about 1590 MB per second. The test replaced the storage and ran on the same
computer, so in your installation the network and the storage set the speed.
