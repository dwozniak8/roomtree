# Roomtree mail

Reads and sends email with the mailboxes of your own mail server, for the people and rooms in Roomtree. The
[mail guide](../../docs/mail.md) shows how to use it, and the [OpenAPI document](../../docs/api/mail.yaml) lists its
routes.

Mail is not a mail server: it receives nothing from the internet and filters no spam. It keeps no copy of
your messages.

## Container

Build it from the repository root:

```sh
docker build -t roomtree-mail -f apps/Dockerfile --build-arg APP=mail .
```

Mail uses two PostgreSQL databases: the shared `core` database, and one of its own for the assigned
mailboxes and the IDs of sent messages. Create the second one yourself, for example with `CREATE DATABASE roomtree_mail;`. Both can be on
the same server, which needs PostgreSQL 15 or newer. Our tests use 17.

The image contains a migration command for each. Run both once per deployment, before the service
starts. If you run several services, `roomtree-core-migrate` is needed only once for all of them:

```sh
docker run --rm -e CORE_DATABASE_URL roomtree-mail roomtree-core-migrate
docker run --rm -e DATABASE_URL roomtree-mail roomtree-mail-migrate
```

Then start the service. Replace the example values with your own:

```sh
docker run -p 3703:3000 \
  -e CORE_DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree \
  -e DATABASE_URL=postgres://USER:PASSWORD@db.example.com:5432/roomtree_mail \
  -e PUBLIC_URL=https://mail.example.com \
  -e JWT_ISSUER=https://app.example.com \
  -e JWT_JWKS_URL=https://app.example.com/.well-known/jwks.json \
  -e IMAP_HOST=imap.example.com \
  -e SMTP_HOST=smtp.example.com \
  -e MAIL_ENCRYPTION_KEYS \
  -e SERVER_KEY_HASHES \
  roomtree-mail
```

The [integration guide](../../docs/integration.md#configure-the-services) describes the variables of every
service, and the [mail guide](../../docs/mail.md#connect-your-mail-server) those of mail. Set `DRIVE_URL` too if
you run `drive`: people can then attach its files and save attachments to rooms. `SERVER_KEY_HASHES` is
optional elsewhere, but without a server key nobody can assign a mailbox.

## Backups

- Back up the mail database. It is small, and has the passwords of the mailboxes in encrypted form.
- Keep `MAIL_ENCRYPTION_KEYS` somewhere else. Whoever has both can read every mailbox.
- Your messages are only on your mail server. Back them up there.
- After restoring an older mail database, it does not know the messages that were sent in the meantime. A frontend
  that repeats such a request would send the email again.

If a restored mail database is older than `core`, mailboxes of people and rooms that were deleted in the
meantime are back, but nobody can open them. Delete them with the server key.
