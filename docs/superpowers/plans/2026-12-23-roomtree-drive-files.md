# Files in rooms (plan 3A)

**Spec:** [the drive design](../specs/2026-12-23-roomtree-drive-design.md), without folders and attachments. **Issue:** [#37](https://github.com/roomtree-dev/roomtree/issues/37).

This is a record of what was built and decided, not a list of steps.

| Plan | Delivers | State |
|---|---|---|
| **3A (this one)** | files in rooms: upload, links, download, limits, cleanup; image, Compose, SDK, documentation | done |
| 3B | folders and directory upload | not started |
| 3C | attachments and files in chat messages | not started |

## What changed

- **`service-kit`:** a service can have its own variables, dependencies, a background task and routes with a raw body.
- **`apps/drive`:** the service.
- **`packages/sdk`:** `@roomtree/sdk/drive`, with `uploadFile` for progress, repetition and cancelling.
- **`packages/testing`:** the containers of two storages.
- **`examples`:** drive and its storage, which has no published port, a network that only drive shares, and creates its credentials at the first start.

## Storage trial

Run with the AWS SDK 3.1194.0 on Docker for Mac (arm64): bucket checks, 1 GB streamed both ways with the same SHA-256, an empty object, ranges, an aborted upload, missing objects, repeated deletion, 20 uploads of 20 MB at once, and a killed container with a named volume. All three products passed.

| Product | 1 GB there and back | Memory of the container afterwards |
|---|---|---|
| **Versity Gateway 1.12.0** | 10.5 s | 47 MB |
| Garage 2.6.0 | 10.1 s | 8.5 MB |
| RustFS 1.1.0 | 11.7 s | 134.5 MB |

The example uses Versity Gateway: it has a health check and needs no configuration file. The tests also store, read and delete with Garage.

## Memory of drive

50 transfers of 1 GB at once, with the storage replaced by a local program, on an Apple M3: 161 MB before, at most 353 MB during uploads (991 MB/s) and 340 MB during downloads (1591 MB/s). The test in the repository uses 20 files of 20 MB.

## Decisions

- **Files are listed by ID,** so the latest announced comes first, not the latest uploaded.
- **`file_too_large` states the limit in the existing `errors` field,** so the format of errors did not change.
- **100 MB is 104857600 bytes** and 5 GB is 5368709120 bytes. Empty files are allowed.
- **Several ranges, or one that cannot be parsed, give the whole file.** `HEAD` does not ask the storage.
- **After a failed transfer the object stays for up to two hours,** because the storage may still be writing it. It is deleted at once only when the storage has confirmed it.
- **An upload that stalls is closed without an answer.** If the storage is the slow side, the answer is `503`.
- **An object that the storage does not delete is tried again after a minute.** The same pass goes on with the others, and the failure is logged at its end. The row is moved only while it is locked, and only if no file uses it, so this does not weaken the protection of objects in use.
- **A connection on which nothing moves for two minutes is closed,** in every service. This covers clients that go silent after an early answer, a storage that stalls during a download, and a client that stops reading. A client that stops reading may take up to four minutes, because filling the buffers counts as movement. The limit is longer than the 60 seconds of an upload, whose error can therefore still be answered.
- **The type of a raw body is ignored,** even when it is malformed.
- **The cleanup never selects an object that a file uses,** in addition to the time limit of the spec.
- **Content types, ranges and download names use a little code of our own,** because the spec allows the AWS SDK as the only new dependency of the service.
- **`uploadFile` deletes the announced file** when it finally gives up, so that it does not take up space. After `file_already_uploaded` it never does, because the content is stored.
- **`pnpm generate` runs only the snapshot tests,** not every test of the services.

## Left for later

- [#33](https://github.com/roomtree-dev/roomtree/issues/33): previews of more file types.
- Every response has new links, so a browser caches a file only while the client keeps using the same link.
- A video that is paused for more than an hour needs a new link.
- If the answer to `POST /v1/rooms/{id}/files` is lost, the announced file reserves its space for up to 24 hours.
- An upload that is still running 24 hours after its file was announced is removed with the file.
- A client that sends the rest of a refused upload very slowly, but without a pause, can keep its connection. The proxy has to limit that.
- AWS S3 itself and a storage behind HTTPS were not tested.
