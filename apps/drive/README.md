# Roomtree drive

Files and folders in Roomtree rooms, kept in an S3-compatible storage. The [drive guide](../../docs/drive.md) shows
how to use it, and the [OpenAPI document](../../docs/api/drive.yaml) lists its routes.

Drive does not scan files for viruses, and a deleted file cannot be restored.

## Container

Build it from the repository root:

```sh
docker build -t roomtree-drive -f apps/Dockerfile --build-arg APP=drive .
```

Drive uses two PostgreSQL databases: the shared `core` database, and one of its own for the names, sizes
and other data of files. Create the second one yourself, for example with
`CREATE DATABASE roomtree_drive;`. Both can be on the same server,
which needs PostgreSQL 15 or newer. Our tests use 17.

The image contains a migration command for each. Run both once per deployment, before the service
starts. If you run several services, `roomtree-core-migrate` is needed only once for all of them:

```sh
docker run --rm -e CORE_DATABASE_URL roomtree-drive roomtree-core-migrate
docker run --rm -e DATABASE_URL roomtree-drive roomtree-drive-migrate
```

Then start the service. Replace the example values with your own:

```sh
docker run -p 3702:3000 \
  -e CORE_DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree \
  -e DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree_drive \
  -e PUBLIC_URL=https://drive.example.com \
  -e JWT_ISSUER=https://app.example.com \
  -e JWT_JWKS_URL=https://app.example.com/.well-known/jwks.json \
  -e S3_ENDPOINT=http://storage.example.com:7070 \
  -e S3_BUCKET=roomtree \
  -e S3_ACCESS_KEY_ID \
  -e S3_SECRET_ACCESS_KEY \
  roomtree-drive
```

`PUBLIC_URL` is also the beginning of every link to a file, so browsers must be able to reach it. The
[drive guide](../../docs/drive.md#run-it) shows the settings for a reverse proxy.

## Variables

The [integration guide](../../docs/integration.md#configure-the-services) describes the variables of
every service. Drive has these as well:

| Variable               | Required | Meaning                                                                    |
| ---------------------- | -------- | -------------------------------------------------------------------------- |
| `S3_ENDPOINT`          | no       | `http(s)` address of the storage, as drive reaches it; without it, AWS     |
| `S3_REGION`            | no       | `us-east-1` by default                                                     |
| `S3_BUCKET`            | yes      | a bucket that nothing else uses                                            |
| `S3_ACCESS_KEY_ID`     | yes      | credentials for the bucket; temporary ones are not supported               |
| `S3_SECRET_ACCESS_KEY` | yes      | their secret; changing it makes all links to files invalid                 |
| `S3_FORCE_PATH_STYLE`  | no       | `true` or `false`; `true` by default when `S3_ENDPOINT` is set             |
| `MAX_FILE_BYTES`       | no       | the largest file; 104857600 (100 MB) by default, at most 5368709120 (5 GB) |
| `MAX_SPACE_BYTES`      | no       | the total size of the files in one space; no limit by default              |

## Storage

Only drive talks to the storage, so do not publish its port. It needs no CORS rules, bucket policies or
lifecycle rules. When drive starts, it checks the bucket, creates it if it is missing, and stops with a
message if it cannot use it. Later, while the storage is down, uploads and downloads give `503`, and
everything else works.

You can use any S3-compatible storage. Our tests cover:

| Product                                                 | Version | Tests                                        |
| ------------------------------------------------------- | ------- | -------------------------------------------- |
| [Versity Gateway](https://github.com/versity/versitygw) | 1.12.0  | all of drive; also in [the example][compose] |
| [Garage](https://garagehq.deuxfleurs.fr/)               | 2.6.0   | storing, reading and deleting                |

- **Versity Gateway** keeps the files in an ordinary folder. Its file system must support extended
  attributes; if it does not, give the gateway a second folder with `--sidecar`.
- **AWS S3**: leave `S3_ENDPOINT` out and set `S3_REGION`. The credentials need `s3:ListBucket` for the
  bucket, and `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` for its objects.
- **Turn versioning off** for the bucket. Otherwise the storage keeps the content of deleted files.
- We do not recommend MinIO, whose community edition is no longer maintained.

[compose]: ../../examples/compose.yaml

## Backups

Back up **the database first, then the bucket.** Everything that the database lists was then already in
the bucket, except for files that were deleted in between.

| After restoring                    | Result                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| a bucket newer than the database   | some objects belong to no file and only take up space                             |
| a database newer than the bucket   | some files give [`content_missing`](../../docs/errors.md#content_missing)         |
| a drive database older than `core` | files of rooms that were deleted in the meantime remain, but nobody can read them |

Deleted files stay in your backups for as long as you keep those.
