# Folders and directory upload (plan 3B)

**Spec:** [the drive design](../specs/2026-12-23-roomtree-drive-design.md), sections 4, 5.3, 5.4, 7 and 11. **Issue:** [#51](https://github.com/roomtree-dev/roomtree/issues/51).

This is a record of what was built and decided, not a list of steps.

| Plan | Delivers | State |
|---|---|---|
| 3A | [files in rooms](2026-12-23-roomtree-drive-files.md) | done |
| **3B (this one)** | folders, and uploading a whole directory | done |
| 3C | attachments and files in chat messages | not started |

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
| without a folder | 1102 | 7 ms |
| in one new path of three folders | 1009 | 8 ms |
| each in a new folder | 422 | 14 ms |

Deleting a folder with 100,000 files took 0.6 s, and 0.7 s when they were in 5,000 folders. Announcing a file in the same room waited that long, in another room of the same space up to 0.2 s, and lists did not wait. A folder change while 40 clients were uploading into the same room took at most 57 ms.

## Decisions

- **An advisory lock stands in front of the lock on the row of the room.** PostgreSQL lets new shared locks on a row pass a waiting exclusive one. With 40 clients uploading, one folder change waited for more than two minutes. Advisory locks are given out in order.
- **A path is first looked up with the shared lock.** Only if a folder is missing, a new transaction takes the exclusive one, looks again and creates it. Changing the lock within a transaction would let two of them wait for each other.
- **Order of locks:** the room, files, objects, the used bytes of the space.
- **`file-selector` is not used,** although it is popular. In a secure context it reads directories with `getAsFileSystemHandle`, where Chrome leaves out names such as `12:30.png`, `what?.txt` or `~a` without an error: 10 of 15 in our trial. The older `webkitGetAsEntry` gave all of them, and needs about 40 lines.
- **Whoever may not rename or move a folder gets `insufficient_role`,** because the design has no code of its own for this.
- **`invalid_folder_move` is also the answer when a new folder would be too deep.** A `folderPath` with more than 32 names is `validation_failed`.
- **An unknown `folderId` in the list of files is `folder_not_found`,** not an empty list.
- **A `member` can delete another person's folder** if it is empty or has only their own files, as the design says.
- **`uploadDirectory` does not throw.** After an abort too, `failed` has everything that was not sent, and can be passed in again.
- **`filesFromEvent` leaves out `.DS_Store` and `Thumbs.db`.**
- **Drive needs PostgreSQL 15 or newer,** for a unique constraint that treats two empty parents as equal.

## Left for later

- Without a connection, `uploadDirectory` still tries every file, with all repetitions. The frontend can stop it with `signal`.
- Requests that wait for a large deletion in their room each hold a database connection of the replica.
- If one dropped file or directory cannot be opened, `filesFromEvent` rejects the whole drop.
- Dropping was tested only in Chrome, not in Firefox or Safari.
