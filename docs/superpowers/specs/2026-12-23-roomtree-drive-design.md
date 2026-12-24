# Roomtree: Drive Design (Stage 3)

Date: 2026-12-23
Status: approved

This document builds on the [foundation design](2026-12-23-roomtree-foundation-design.md). Identity, rooms, roles, errors, lists and deployment work as described there unless this document says otherwise. The neighbouring service is described in the [chat design](2026-12-23-roomtree-chat-design.md).

## 1. Goal

Drive adds files to the rooms of the foundation. As before, we ship no UI.

**Definition of done:** a developer from outside the team, using only the documentation, starts Docker Compose, uploads a directory with files to a room as one person, and browses and downloads it as another. A person without access to the room cannot download it, not even with a link that worked before they lost access.

### Scope

- uploading, listing, renaming, moving, downloading and deleting files in a room
- folders inside a room, and uploading a whole directory with its subdirectories
- links that a browser can use in `<img>`, `<video>` and `<a>`
- a storage limit per space
- files attached to chat messages

It is delivered in three plans:

| Plan | Delivers |
|---|---|
| 3A | files in rooms: the service, its image, Compose, SDK and documentation |
| 3B | folders, and uploading a whole directory |
| 3C | `attachments` in chat, loading messages by ID, and an example that uses both services |

### Out of scope

- resumable uploads (section 5.5)
- versions and a trash (section 7)
- moving files and folders to another room, and copying them
- downloading a folder as one archive
- previews, thumbnails and virus scanning (section 9)
- search, including in the content of files
- public links for people without an account
- live notifications about new files
- editing documents together

## 2. Decisions

| Topic | Decision |
|---|---|
| Path of the bytes | through drive in both directions; the storage is never public |
| Storage | any S3-compatible storage; the example uses Versity Gateway, or Garage if the trial in section 13 fails |
| Upload | one request per file, 100 MB by default, 5 GB at most |
| Structure | a file belongs to one room, and folders inside the room organise it; permissions come only from the room |
| Changing content | not possible; new content is a new file |
| Deletion | permanent and immediate, as for rooms and messages |
| Attachments | one general list of references, `attachments`, for all services; no service calls another |
| Previews and scanning | not included; support for file types and previews is a later task |
| Links | valid for an hour, and access is checked again on every use |
| Unsafe types | always downloaded, never displayed |

## 3. Architecture

```
frontend ──(HTTP: JSON and bytes)──► drive replica ──► core database (roles)
                                          ├──────────► drive database (files)
                                          └──────────► S3 storage (bytes, private)
```

- `apps/drive` depends on `service-kit` and `core`. It has its own database, set in `DATABASE_URL`.
- Every request checks roles in `core`. The drive database stores no roles.
- Drive streams bytes. It never holds a whole file in memory or on its own disk.
- One module talks to the storage. It uses only `HeadBucket`, `CreateBucket`, `PutObject`, `GetObject` and `DeleteObject`, because S3-compatible products differ most in everything beyond that. It is built on `@aws-sdk/client-s3`. The only other new dependency is `p-limit`, for the changes that wait in one room.
- The storage needs no public address, certificate, CORS rules, bucket policies or lifecycle rules.

**Why not presigned URLs.** They would take the bytes off drive. In return, every installation would need a second public address with TLS and CORS, and a link would keep working after its holder lost access. Presigned `PUT` cannot be replaced with presigned `POST` everywhere: Cloudflare R2, for example, does not support it. If the traffic ever becomes too much for drive, downloads can redirect to the storage without a change to the API.

### Changes to `service-kit`

- A service can add its own variables, so that all configuration problems are still printed at once.
- A service can check its dependencies at startup and run a background task that stops with the service.
- A route can accept a body that is not JSON.
- An upload that the client interrupts is logged as `upload_interrupted` at the level `info`. It must not be logged as `service_unavailable`, although the error looks like a lost connection to a dependency.
- The schema of `attachments` (section 10).

`core` does not change.

## 4. Data model

| Table | Fields |
|---|---|
| `folders` | `id` (UUID), `room_id`, `parent_id` (empty at the top of the room), `name`, `created_by`, `created_at`, `updated_at` |
| `files` | `id` (UUID), `room_id`, `space_id`, `folder_id` (empty at the top of the room), `uploader_id`, `name`, `content_type`, `size`, `sha256`, `metadata`, `object_id`, `created_at`, `updated_at`, `uploaded_at` |
| `objects` | `id` (UUID, also the key in the storage), `delete_after` |
| `deleted_rooms` | `room_id` (primary key), `deleted_at` |
| `space_usage` | `space_id` (primary key), `used_bytes` |

- A file belongs to exactly one room, and its room never changes. Access to the file is access to the room.
- A file without `uploaded_at` is waiting for its content. Only its uploader and the server key can see it.
- `name` of a file or folder has 1 to 255 characters, without `/`, `\` and control characters, and is not `.` or `..`.
- `uploader_id` and `created_by` are empty for what was created with the server key.
- `metadata` is the adopter's JSON object, up to 16 KB, with the same rules as for rooms.
- The key in the storage is a random ID. It contains no name, room or user.
- `objects` has a row for everything that is, or may be, in the storage. A row with `delete_after` is deleted from the storage after that time. This one rule covers deleted files, failed uploads and crashes.

### Folders

A folder organises the files of one room. It has no permissions of its own: whoever can read the room sees all of its folders. A part that needs other permissions is a child room.

- Folder names are unique within their parent, compared exactly, so a path always leads to one folder. `folder_name_taken` reports a conflict.
- File names are not unique. Two people can upload `notes.pdf` to one folder, and pasted images are often all called `image.png`.
- Folders can be nested 32 levels deep.
- Creating, moving and deleting folders takes a lock on the room, an advisory lock of PostgreSQL. Adding a file, or moving one, takes the same lock as a shared one. Two moves at once therefore cannot make a folder its own ancestor, and no file can land in a folder that is being deleted.
- After waiting for the lock or for a file, a request checks the role again.
- The changes in one room use at most 4 of the 10 database connections of a replica, and uploads that are being finished 2 more. A change that has waited 5 seconds for others is answered with `503 service_unavailable`.

| Endpoint | Action | Who |
|---|---|---|
| `GET /v1/rooms/{id}/folders` | the folders of the room at every level, page by page, each with its `parentId`; the frontend builds the tree | `viewer` |
| `POST /v1/rooms/{id}/folders` | create a folder: `name`, `parentId` | `member` |
| `PATCH /v1/folders/{id}` | rename it, or move it within the room | its creator, if still a `member`, or an `admin` |
| `DELETE /v1/folders/{id}` | delete it with everything in it | a `member`, if all the files in it are theirs, or an `admin` |

Deleting a folder is one transaction, for however many files it contains: their storage is freed by the cleanup in section 7. If it contains someone else's file, a `member` gets `403 not_file_uploader` and nothing is deleted. This includes a file that is still being uploaded, so nobody removes the folder from under someone else's upload.

## 5. Uploading

### 5.1 API

| Endpoint | Action | Who |
|---|---|---|
| `GET /v1/rooms/{id}/files` | uploaded files, newest first; `folderId` limits them to one folder, and `folderId=root` to the top of the room | `viewer` |
| `POST /v1/rooms/{id}/files` | announce a file: `name`, `size`, and optionally `folderId`, `folderPath`, `contentType`, `sha256`, `metadata` | `member` |
| `PUT /v1/files/{id}/content` | send its content | the uploader, if still a `member` |
| `GET /v1/files/{id}` | one file | `viewer` |
| `GET /v1/files?ids=…` | up to 100 files by ID; missing and inaccessible ones are left out | `viewer` |
| `PATCH /v1/files/{id}` | change `name`, `metadata` or `folderId` | the uploader, if still a `member`, or an `admin` |
| `DELETE /v1/files/{id}` | delete | the uploader, if still a `member`, or an `admin` |
| `GET /v1/content/{link}` | the bytes | anyone with a valid link, see section 6 |
| `GET /v1/spaces/{id}/usage` | `usedBytes` and `maxBytes` | server key only |

The server key can use all of these. Without access to the file's room, the answer is `404 file_not_found`, the same as for a file that does not exist.

Files are uploaded in two steps, so that a wrong size, a missing role or a full space is reported before any bytes are sent, and so that a failed transfer can be repeated.

### 5.2 The path of an upload

1. `POST` checks the role, the size limit and the space limit, reserves the size in `space_usage` and creates the file.
2. `PUT` checks the role again and creates an `objects` row with `delete_after` two hours ahead. Only then does it start writing to the storage.
3. Drive passes the bytes on, counts them and computes their SHA-256.
4. After the storage confirms, drive checks the size, the checksum and once more the role. In one transaction it links the object to the file, clears `delete_after` and sets `uploaded_at`. From that moment others see the file.

The body of `PUT` is the raw content, with any `Content-Type`; the type given in `POST` is the one that counts. `Content-Length` is optional, but must match `size` if present. The response contains the file with its `sha256`, so a client can compare it.

### 5.3 Uploading a directory

Browsers hand over a chosen or dropped directory as a list of files with relative paths. There is no special kind of upload for it: each file is uploaded as above, with its path.

- `folderPath` is a list of folder names, such as `["Photos", "2026"]`, below `folderId` or the top of the room. `POST` finds these folders and creates the missing ones in the same transaction, so files can be sent in any order and at the same time.
- Uploading a directory whose name exists already adds its files to that folder. It replaces nothing.
- A directory is not one unit. If some files fail, the others stay, and the client repeats only the failed ones.
- The SDK has a helper that takes the files from the browser, sends four at a time, repeats failures, and reports the progress and the files that could not be sent.
- Browsers leave out empty directories. A client that knows about them creates them with `POST /v1/rooms/{id}/folders`.

### 5.4 Failures

| What happens | Result |
|---|---|
| The connection drops, or no bytes arrive for 60 seconds | nothing is stored; `PUT` can be repeated from the beginning |
| The content is longer or shorter than `size` | `422 size_mismatch`; drive stops reading at the first excess byte |
| The checksum differs from the announced one | `422 checksum_mismatch`; the object is deleted |
| The storage is unavailable | `503`; `PUT` can be repeated |
| The replica stops | as with a dropped connection; the `objects` row makes sure that nothing is left behind |
| Two `PUT` requests at once | the first to finish wins; the other gets `409 file_already_uploaded` and its object is deleted |
| The response is lost | repeating gives `409 file_already_uploaded`, which means success |
| The person loses access during the upload | `404`, and the object is deleted |
| The file, its folder or its room is deleted during the upload | `404`, and the object is deleted |
| No content for 24 hours after `POST` | the file is deleted and its reserved size released |

One `PUT` can take at most an hour. This is shorter than the two hours in step 2, so the cleanup never deletes an object that is still being written.

### 5.5 Limits

- `MAX_FILE_BYTES` limits one file. The default is 100 MB. The highest value is 5 GB, the most that S3 accepts in one `PutObject`.
- Any type is accepted. The type is only what the uploader claims, so rejecting some of them would protect nobody. Section 6.2 makes serving them safe.
- The adopter's reverse proxy must allow bodies of this size and should not buffer them. The documentation shows the settings.

**Resumable uploads.** An interrupted upload starts from the beginning. This is acceptable at 100 MB, and annoying for gigabytes on a phone. The IETF is finishing a standard, "Resumable Uploads for HTTP", which comes from the tus project. We expect to add it later at the same `PUT` address; whether the final standard allows that without changes has not been checked yet.

## 6. Downloading

### 6.1 Links

A browser cannot send a token in `<img src>` or in an ordinary download. Therefore every uploaded file in a response contains `links`:

| Field | Meaning |
|---|---|
| `download` | saves the file under its name |
| `inline` | displays it; `null` for types that are not safe to display |
| `expiresAt` | one hour after the response |

- A link leads to `PUBLIC_URL/v1/content/…` and contains the file, the user, the kind and the expiry time, signed by drive. No database write is needed, so a list of 200 files is as cheap as before.
- The signature uses a key derived from `S3_SECRET_ACCESS_KEY`. No further secret has to be configured, and whoever knows that one can read the files anyway. Changing it invalidates all links.
- **Every use checks access again.** Losing a role, a room becoming private, a disabled user and a deleted file therefore take effect with the next request. A transfer that is already running finishes.
- A link created for the server key names no person. It works until it expires or the file is deleted.
- Whoever receives a copy of a link can use it for up to an hour, as long as the person it was created for has access. Links are secrets for that time. Drive does not log them; the documentation asks adopters to keep them out of the logs of their proxy.
- An expired or invalid link returns `403 invalid_link`. A client then loads the file again, for example with `GET /v1/files?ids=…`. After losing access it returns `404 file_not_found`.

One range per request is supported, so videos can be played from the middle. `ETag` is the checksum. `Cache-Control: private, no-cache` lets a browser keep the content, but makes it ask first; the answer is `304` if access remains.

### 6.2 Serving other people's files safely

A file can be an HTML page or an SVG image with a script. If it opened on an address the frontend trusts, the script would act as the person viewing it.

- Only these types are displayed: `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `text/plain`, and the common types of `audio` and `video`. The list is fixed.
- Everything else, including HTML, SVG and PDF, is served as `application/octet-stream` with `Content-Disposition: attachment`. A frontend can still fetch a PDF and render it with its own viewer.
- Every response has `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Referrer-Policy: no-referrer`. A file that lies about its type is a broken image, not a page.
- The name goes into `filename*`, encoded, with an ASCII version in `filename`.
- Drive uses no cookies. The documentation requires that it has its own host name and is not mounted under a path of the frontend.

## 7. Deleting and cleaning up

Deletion is permanent. `DELETE` removes the `files` row, reduces `space_usage` and sets `delete_after` of the object to now, in one transaction. The links stop working at once. Repeating it returns `404`.

A background task runs every 10 seconds in each replica. It takes objects whose `delete_after` has passed, with `FOR UPDATE SKIP LOCKED`, deletes them from the storage and then removes their rows. When the storage is unavailable, they wait and the task tries again. It also deletes the files from the last row of section 5.4.

Drive reads the `core` events with the consumer that `core` already provides.

| Event | Action |
|---|---|
| `room.deleted` | lock the room, add it to `deleted_rooms`, and delete its files and folders as above |
| `user.deleted` | nothing: the files stay with their room, and `uploaderId` no longer has a profile, as with chat messages |

- Handling an event only changes the database. An unavailable storage therefore does not hold up later events.
- An upload to a room that is marked as deleted returns `404`, so nothing can stay behind.
- `core` refuses access to a deleted room at once, before the cleanup runs.

**Versions and trash.** There are none, and the documentation says clearly that deleting a file or folder cannot be undone. Content never changes, so a file ID always means the same bytes. This keeps chat attachments, links and caching simple. Both features would keep content that people believe is gone, count it towards the limit and need rules for when it finally disappears.

## 8. Storage limit

`MAX_SPACE_BYTES` limits the total size of the files in one space. It is the same for every space, and there is no limit by default.

- `POST` returns `422 space_full` when the file does not fit. Reserved sizes count, so many uploads at once cannot exceed the limit.
- Lowering the limit deletes nothing. It only stops new uploads.
- An adopter who needs a different limit per customer reads `GET /v1/spaces/{id}/usage` and decides in their own backend. Limits per space can be added later.

## 9. Previews and virus scanning

Drive first only stores files and serves them as they are. Support for file types and their previews is a [later task](https://github.com/roomtree-dev/roomtree/issues/33). A file is available to the room as soon as it is uploaded, and the documentation says clearly that it has not been scanned.

- **Previews:** `inline` shows the original image. A frontend that shows many large photos will load slowly. An adopter can run an image proxy, such as imgproxy, next to drive.
- **Scanning:** ClamAV recommends 3 to 4 GB of memory, more than the rest of Roomtree needs. If it is added, it belongs between steps 3 and 4 of section 5.2, as an optional setting: a file simply appears later.

## 10. Attachments

Things in one service can point to things in another: a message to a file today, a task to a message later. All services use one format for this, so that a new service needs no new field in the existing ones. This becomes a rule of the foundation.

```json
"attachments": [{ "type": "drive.file", "id": "01a2…" }]
```

- `type` is the name of the service and the kind of thing, such as `drive.file` or `chat.message`. Adopters can use types of their own, such as `acme.invoice`. It has up to 100 characters: lowercase letters, digits and `-`, in two parts separated by a dot.
- `id` is a string of up to 255 characters. Not every service or adopter uses UUIDs.
- The list has up to 20 entries, in the order given, without repetitions.
- **The service that stores a reference does not interpret it.** It checks only the format, not whether the type is known or the thing exists, and its documentation says so.
- **The service that owns the thing checks access.** A reference grants none. Its ID is visible to everyone who can read the message.
- **Every service lets clients load its things by ID,** up to 100 at once, and leaves out what is missing or inaccessible without saying which. In drive this is `GET /v1/files?ids=…`; chat gets `GET /v1/messages?ids=…`.

`service-kit` contains the schema, so that all services check the format in the same way.

### In chat (plan 3C)

1. The frontend uploads the file to the room with drive.
2. It sends the message with `attachments`. The message may then have an empty `text`.
3. Readers group the references of the messages on the screen by type, and load each group with one request to its service.

- What the owner leaves out is shown as unavailable, and an unknown type as an unsupported attachment.
- Files and messages live separately. Deleting a message keeps the file in its room; a frontend that wants both gone deletes both. Deleting a file leaves the reference in the message.
- A file from another room is visible only to readers who have access to that room.
- A file whose message was never sent remains in the room's list, where its uploader can delete it.
- An edit can replace `attachments`. Deleting a message erases them.

## 11. Errors

New codes, each with a description in the error reference:

| Code | Status |
|---|---|
| `file_not_found` | `404` |
| `folder_not_found` | `404` |
| `folder_name_taken` | `409` |
| `invalid_folder_move` | `422`, into itself, below itself or too deep |
| `content_missing` | `404`, when the file exists but the storage has lost its content; also logged as an error |
| `not_file_uploader` | `403` |
| `invalid_link` | `403` |
| `file_already_uploaded` | `409` |
| `file_too_large` | `422`, with the limit |
| `space_full` | `422` |
| `size_mismatch`, `checksum_mismatch` | `422` |
| `invalid_range` | `416` |

If a database or the storage is down, requests that need it return `503`. An error after the first bytes of a download can only end the connection; the client notices that the content is shorter than `Content-Length`. Logs contain no file names, metadata, links or storage credentials.

## 12. Configuration

In addition to the variables of the foundation:

| Variable | Required | Description |
|---|---|---|
| `S3_ENDPOINT` | no | address of the storage as drive sees it; without it, AWS |
| `S3_REGION` | no | defaults to `us-east-1` |
| `S3_BUCKET` | yes | bucket used only by this installation |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | yes | credentials; temporary ones are not supported |
| `S3_FORCE_PATH_STYLE` | no | defaults to `true` when `S3_ENDPOINT` is set |
| `MAX_FILE_BYTES` | no | defaults to 100 MB, at most 5 GB |
| `MAX_SPACE_BYTES` | no | no limit by default |

At startup drive checks that it can reach the bucket and creates it if it is missing and the credentials allow it. Otherwise it does not start and says why.

The SDK is set to send checksums only when required, because its newer default is not accepted by every S3-compatible storage.

## 13. Deployment

- The image is `roomtree-drive`. It contains `roomtree-drive-migrate`, which a deployment runs once before the service starts, after `roomtree-core-migrate`. The rules for `core` migrations also apply to the drive database.
- `/health/ready` covers both databases, but not the storage. Without the storage, lists and deletion still work.
- Replicas share nothing but the databases and the storage.
- A stopping replica gives running transfers 8 seconds, as every service does. Longer ones are interrupted and can be repeated.

### Storage in the example

The Compose example gets one more container, Versity Gateway, which offers S3 on top of an ordinary folder. Its port is not published, and its credentials are generated when the example starts. The file system of the folder must support extended attributes, or the gateway must be told to keep its metadata in a separate folder.

**Trial first.** The first task of plan 3A runs Versity Gateway, Garage and RustFS against the five operations of section 3, with streamed bodies, range requests and Docker volumes on Linux and macOS. If Versity Gateway fails, the example uses Garage. RustFS has the same license as Roomtree and is the next alternative; it reached version 1.0 only in September 2026. Drive's code is the same for all three.

Every adopter can use another storage instead: AWS S3, a hosted compatible service, or Garage, SeaweedFS or RustFS. The documentation lists the ones our tests cover, with the versions, and does not recommend MinIO, whose community edition is no longer maintained.

## 14. Backups

Drive's data is in two places, its database and the bucket. **The database is backed up first, then the bucket.** Everything the database lists was then already in the bucket, except for files deleted in between.

| After restoring | Result |
|---|---|
| a bucket newer than the database | some objects belong to no file; they only take up space |
| a database newer than the bucket | some files return `404 content_missing` |
| a drive database older than `core` | files of rooms deleted in the meantime remain; nobody can read them |

Deleted files stay in the adopter's backups for as long as those are kept.

## 15. Documentation and SDK

- `docs/api/drive.yaml` is generated from the route schemas and checked by CI.
- The SDK gets `@roomtree/sdk/drive`, with the typed client and helpers that upload one file or a whole directory, with progress and repetition after a failure.
- The integration guide gets a page about drive: uploading, showing images, links, the reverse proxy, choosing a storage, backups, and what drive does not do (section 9).

## 16. Testing

- **Storage:** real PostgreSQL and the storage from the example in containers, no mocks. A smaller set of tests for the storage module also runs against Garage.
- **Uploads:** every row of the table in 5.4, including a killed replica. Afterwards the storage contains exactly the objects that the database expects, and `space_usage` equals the sum of the sizes.
- **Folders:** many uploads at once that create the same path make each folder once; two opposite moves at once make no cycle; a folder deleted during an upload into it leaves nothing behind; random trees and operations compared with a simple reference implementation.
- **Access:** each way of losing access, with a link created before: a removed role, a room made private, a disabled user, a deleted room and a deleted file.
- **Information disclosure:** a file in an inaccessible room, one still waiting for its content and one that does not exist give the same answer to other people. `ids` leaves them out without saying which.
- **Links:** changed, expired, and signed with another key.
- **Dangerous files:** HTML, SVG and a script with a false type, opened in a real browser, run nothing. Names with quotes, line breaks and non-Latin letters arrive correctly.
- **Limits:** many uploads at once cannot exceed the space limit, and concurrent uploads to a room that is being deleted leave nothing behind.
- **Memory:** 50 transfers of 1 GB at once. The documentation states the measured speed and memory use of one replica.
- **End to end:** the definition-of-done scenario runs in CI on Docker Compose.
