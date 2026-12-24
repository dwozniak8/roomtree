# Folders and directory upload (plan 3B)

**Spec:** [the drive design](../specs/2026-12-23-roomtree-drive-design.md), sections 4, 5.3, 5.4, 7 and 11. **Issue:** [#51](https://github.com/roomtree-dev/roomtree/issues/51).

This is a record of what was built and decided, not a list of steps.

| Plan | Delivers | State |
|---|---|---|
| 3A | [files in rooms](2026-12-23-roomtree-drive-files.md) | done |
| **3B (this one)** | folders, and uploading a whole directory | done |
| 3C | [attachments in chat messages](2026-12-24-roomtree-attachments.md) | done |

## What changed

- **`apps/drive`:** the table `folders`, four routes for folders, `folderId` for files, and `folderPath` when a file is announced. The first migration was generated again, because nothing is released yet.
- **`packages/sdk`:** `uploadDirectory`, and `filesFromEvent`, which reads dropped and chosen directories.

## Measurements

One replica, PostgreSQL and the storage in Docker on an Apple M3, four requests at a time.

| Files of 10 KB, sent with `uploadDirectory` | Files per second |
|---|---|
| 2,000 without a folder | 361 |
| 2,000 in one new path of three folders | 350 |
| 2,000 in a tree of about 220 folders | 340 |

| Only announcing 2,000 files | Per second | Slowest 1% |
|---|---|---|
| without a folder | 890 | 9 ms |
| in one new path of three folders | 865 | 10 ms |
| each in a new folder | 335 | 19 ms |

Checking the role again after the lock costs about a fifth of the announcements per second. The first table was measured before that check was added.

Deleting a folder with 100,000 files took 0.5 s, and 0.75 s when they were in 5,000 folders. Announcing a file in the same room waited that long, in another room of the same space up to 0.2 s, and lists did not wait. A folder change while 40 clients were uploading into the same room took at most 57 ms.

## Decisions

- **The lock on a room is an advisory lock.** PostgreSQL lets new shared locks on a row pass a waiting exclusive one. With 40 clients uploading, one folder change waited for more than two minutes. Advisory locks are given out in order. The deletion of a room takes the lock too, so a lock on a row is not needed, and `deleted_rooms` has rows only for deleted rooms.
- **Deleting files takes several statements in one transaction.** A single statement sees the database as it was at its start. An upload that ended meanwhile then left its content in the storage forever.
- **The changes in one room use at most 4 of the 10 connections of a replica,** with `p-limit`, and uploads that are being finished 2 more. They do not need the lock on the room, so a large deletion does not make them fail. All of them wait at most about 5 seconds, with `lock_timeout`. Otherwise nine requests that waited for a large deletion stopped the whole replica.
- **After waiting for a room or a file, a request checks the role again,** and notices a person who was disabled or deleted.
- **A path is first looked up with the shared lock.** Only if a folder is missing, a new transaction takes the exclusive one, looks again and creates it. Changing the lock within a transaction would let two of them wait for each other.
- **Order of locks:** the room, files, objects, the used bytes of the space.
- **`file-selector` is not used,** although it is popular. In a secure context it reads directories with `getAsFileSystemHandle`, where Chrome leaves out names such as `12:30.png`, `what?.txt` or `~a` without an error: 10 of 15 in our trial. The older `webkitGetAsEntry` gave all of them, and needs about 40 lines.
- **Whoever may not rename or move a folder gets `insufficient_role`,** because the design has no code of its own for this.
- **`invalid_folder_move` is also the answer when a new folder would be too deep.** A `folderPath` with more than 32 names is `validation_failed`.
- **An unknown `folderId` in the list of files is `folder_not_found`,** not an empty list.
- **A `member` can delete another person's folder** if it is empty or has only their own files, as the design says.
- **`uploadDirectory` does not throw.** After an abort too, `failed` has everything that was not sent, and can be passed in again.
- **`uploadDirectory` ends early when all other files would fail too:** when access is gone (401, 403, `room_not_found`, `folder_not_found`), when a file has used up its repetitions because nothing answered, or when announcing it still gets a temporary answer such as 503. A temporary answer to the content stops only that file, because it may be about its size. If a file cannot be read, only that file fails.
- **A file that is known to be stored is not in `failed`,** because sending it again would store it twice. If its details could not be loaded, it is in `uploaded` with its ID and without `data`. If the connection is lost just after drive has stored a file, and stays lost, the client cannot know that. The file is then in `failed`, and trying it again stores it a second time.
- **A dropped file or directory that cannot be read is reported like a failed upload,** and does not reject the drop.
- **`filesFromEvent` leaves out `.DS_Store` and `Thumbs.db`.**
- **Drive needs PostgreSQL 15 or newer,** for a unique constraint that treats two empty parents as equal.

## Left for later

- Two or three rooms with large deletions at the same moment can still take all connections of a replica.
- Dropping was tested only in Chrome, not in Firefox or Safari.
