# Error reference

Every error has the type `application/problem+json` ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)).
The only exception is a request that is not valid HTTP.

```json
{
  "type": "urn:roomtree:error:room_not_found",
  "title": "The room does not exist or is not accessible",
  "status": 404,
  "code": "room_not_found",
  "requestId": "0b0c4c5e-6b5e-4b8e-9d0e-0f3f0a6f2f5e"
}
```

Use `code` in your program: it is stable between minor versions, also before 1.0, while `title` can
change. The logs of the service contain the same `requestId`. The errors `validation_failed`,
`attachment_unavailable`, `file_too_large`, `message_too_large` and `too_many_attachments` also have `errors`,
a list of `field` and `message`.

The [SDK](../packages/sdk/README.md) has one code of its own, `unexpected_response`, for a redirect
or a response that did not come from Roomtree.

## ambiguous_credentials

Status 400. The request has both a user token and a server key.

**What to do:** Send only one of them.

## attachment_not_found

Status 404. The email has no attachment with this ID.

**What to do:** Take the ID from `attachments` of the same message.

## attachment_unavailable

Status 422. A thing in `attachments` cannot be sent with this email: the file does not exist, you have no access to it, or its content is still missing. Things that are not a `drive.file` cannot be sent at all. `errors` names each one, such as `attachments.1`. Nothing was sent.

**What to do:** Leave it out, or choose another file.

## author_not_allowed

Status 403. The body contains `authorId`, which only the server key can use.

**What to do:** Leave `authorId` out. With a user token, the author is always the user of the token.

## bad_request

Status 400. The request is malformed: the body is not valid JSON, or a text contains characters that cannot be stored, such as a null character. The URL can also be at fault, when it is badly percent-encoded. A `DELETE` with `Content-Type: application/json` and no body also gives this error.

**What to do:** Correct the request. Leave out `Content-Type` when there is no body.

## change_refused

Status 422. The mail server understood the change, but refuses it. Nothing was lost. Common reasons are a mailbox that is full, so that a message cannot be copied to another folder, and a folder that is read-only.

**What to do:** Tell the person, and check the quota and the permissions of the mailbox on the mail server.

## checksum_mismatch

Status 422. The content that arrived does not have the `sha256` announced for the file, so it was changed on the way or is not the announced file. Nothing was stored.

**What to do:** Send the content again. If the error stays, compute the checksum again: it is the SHA-256 of the exact bytes, as 64 hexadecimal characters.

## client_id_conflict

Status 409. This person has already used the `clientId` in this mailbox, for a message with a different content. Nothing was sent.

**What to do:** Create a new `clientId` for each message, for example with `crypto.randomUUID()`, and repeat a request only as it was.

## contains_private_rooms

Status 409. The room you are deleting has private rooms below it that you cannot access.

**What to do:** Ask an admin of those rooms to delete them first, or delete the room from your backend with the server key.

## content_missing

Status 404. The file is in the database of `drive`, but its content is not in the storage. This can happen after restoring a backup of the database that is newer than the one of the storage.

**What to do:** Restore the storage, or delete the file and upload it again. The logs of `drive` contain the ID of the file.

## credentials_required

Status 401. The route needs credentials that the request does not have. Some routes accept only a user token, and some only a server key.

**What to do:** Check in the [OpenAPI document](api/dashboard.yaml) what the route accepts, and send it. A user token is sent as `Authorization: Bearer <token>`; without `Bearer` it counts as missing.

## drive_not_connected

Status 422. This installation of `mail` has no `DRIVE_URL`, so files from `drive` cannot be attached, and attachments cannot be saved to a room.

**What to do:** [Connect the two services](mail.md#files-from-drive), or hide these functions in your application.

## drive_unavailable

Status 503. `mail` needs `drive` for this request, but cannot reach it at `DRIVE_URL`, or got no answer in time, a redirect, an incomplete file or another unexpected answer. Nothing was sent, and no file was saved. Everything else in `mail` works.

**What to do:** Try again after a moment, for an email with the same `clientId`. If it continues, read the `cause` in the log entry with the same `requestId`. It has the error of `drive` and the ID of that request in the logs of `drive`. An `invalid_token` there means that the two services have different values for `JWT_ISSUER`, `JWT_JWKS_URL` or `JWT_PUBLIC_KEY`.

## empty_message

Status 422. After this edit, the message would have no text, attachments or metadata.

**What to do:** Keep one of them, or delete the message.

## external_id_conflict

Status 409. Another room already has this `externalId`.

**What to do:** Use the existing room, or choose another ID. The server key can find a space with `GET /v1/spaces?externalId=…`.

## external_id_not_allowed

Status 403. A user tried to set `externalId`.

**What to do:** Create the room from your backend with the server key, or leave the field out.

## file_already_uploaded

Status 409. The file already has its content, which never changes. After a lost connection, this means that the earlier upload succeeded.

**What to do:** Treat it as success when you repeat an upload, and load the file with `GET /v1/files/{id}`. For other content, create a new file.

## file_not_found

Status 404. There is no file with this ID, or you have no access to its room. Both look the same. A file that is still waiting for its content is visible only to its uploader. If this happens at the end of an upload, the file or its room was deleted in the meantime, or you lost access.

**What to do:** Check the ID, and that the user has access to the room of the file.

## file_too_large

Status 422. The announced `size` is above the limit of this installation, `MAX_FILE_BYTES`. The entry for `size` in `errors` states the limit.

**What to do:** Send a smaller file, or raise `MAX_FILE_BYTES`.

## folder_name_taken

Status 409. The parent folder, or the top of the room, already has a folder with this name. Names are compared exactly, so `Photos` and `photos` are different.

**What to do:** Use another name, or the existing folder. To upload files into a path that may already exist, use `folderPath`.

## folder_not_found

Status 404. The folder does not exist, was deleted, is in another room, or is in a room that the user cannot read. In `mail`, the mailbox has no such folder, or no trash to which a message can be moved.

**What to do:** Load the folders of the room again. If the folder was just deleted, choose another one.

## insufficient_role

Status 403. The user can see the room, but their role does not allow this action. In `drive`, only the person who created a folder and admins can rename or move it. In `tasks`, only the author of a task and admins can delete it.

**What to do:** Give them a higher role, or hide the action from them. No role lets a user delete a space: do that from your backend with the server key. [Rooms and permissions](integration.md#rooms-and-permissions) lists what each role can do.

## internal_error

Status 500. Something failed that we did not expect.

**What to do:** Find the `requestId` in the logs of the service. If it looks like a bug, open an issue without any private data.

## invalid_assignee

Status 422. The person cannot be assigned to a task of this room: they are not at least a `member` of it. The answer does not say whether they exist.

**What to do:** Offer the people from `GET /v1/rooms/{id}/members` whose `role` is `member` or `admin`, or give the person that role first.

## invalid_folder_move

Status 422. The request would put a folder into itself or into a folder below it, or would make more than 32 levels of folders. Creating a folder can give this error too.

**What to do:** Choose another parent folder.

## invalid_link

Status 403. The link to the content of a file has expired or was changed. Links are valid for one hour. All of them become invalid when `S3_SECRET_ACCESS_KEY` changes.

**What to do:** Load the file again, for example with `GET /v1/files?ids=…`, and use its new `links`.

## invalid_range

Status 416. The `Range` header asks for bytes beyond the end of the file. The `Content-Range` header of the response states the size of the file.

**What to do:** Ask for a range inside the file, or leave the header out.

## invalid_server_key

Status 401. The hash of the server key is not in `SERVER_KEY_HASHES`, or no hashes are set.

**What to do:** Set the variable to the SHA-256 hash of the key, not to the key itself, and restart the service.

## invalid_token

Status 401. The user token cannot be verified: a wrong signature, `iss` or `aud`, a missing or invalid claim, an `iat` in the future, or an algorithm we do not accept. With `JWT_JWKS_URL`, the cause can also be a signing key that is not in your JWKS, or a `kid` that does not match the key's.

**What to do:** Read the `reason` in the log entry with the same `requestId`, and compare the token with [the claims](integration.md#sign-user-tokens). For key problems, see [Publish your public key](integration.md#publish-your-public-key).

## mail_server_unavailable

Status 503. The mail server cannot be reached, did not answer within 30 seconds, broke the connection, or has no valid certificate.

**What to do:** Try again after a moment. If it continues, read the `cause` in the log entry with the same `requestId`, and check `IMAP_HOST`, `IMAP_PORT`, `SMTP_HOST`, `SMTP_PORT` and [the certificate](mail.md#connect-your-mail-server).

## mailbox_address_taken

Status 409. The address is already assigned to a person or a room, perhaps in another space. Upper and lower case do not matter.

**What to do:** Find the mailbox with `GET /v1/mailboxes` and the server key. To give it to someone else, delete it there first; its mail stays on the mail server.

## mailbox_login_failed

Status 422. The mail server refused the `username` and `password`, so nothing was saved.

**What to do:** Create the mailbox on the mail server first, and check whether the server expects the whole address as the username.

## mailbox_not_found

Status 404. The mailbox does not exist, belongs to another person or space, or to a room that the user cannot read. All of them look the same on purpose.

**What to do:** List the mailboxes that the person can open with `GET /v1/mailboxes`.

## mailbox_unavailable

Status 503. The mail server refuses the stored password, or none of the keys in `MAIL_ENCRYPTION_KEYS` can decrypt it. The log names the mailbox. After a refusal the service waits before it tries the same password again: 5 seconds at first, and up to 5 minutes after many refusals.

**What to do:** Save the current password with `PATCH /v1/mailboxes/{id}`, which is tried at once. If it affects every mailbox, check [the keys](mail.md#replace-the-encryption-key).

## membership_not_found

Status 404. The person has no role of their own in this room. They may have an inherited one.

**What to do:** Remove their role in the room above where it was given, or make this room private. Making it private takes away the inherited access of everyone, so first add the members who should stay to this room. If you do it with the server key, nobody is made its admin.

## mention_without_access

Status 422. `mentions` contains someone who cannot read the room, is blocked or does not exist.

**What to do:** Offer people from `GET /v1/rooms/{id}/members`, or add the person to the room first. That list also contains blocked people, so if the error remains, send the message without the mention.

## message_deleted

Status 409. The message has been deleted, so it cannot be edited or get a thread.

**What to do:** Load the message again and show it as deleted.

## message_not_found

Status 404. The message does not exist, or the caller has no access to its room. Both look the same on purpose. In `mail`, the email was moved or deleted, or its folder was created again.

**What to do:** Check the ID, and that the token is for the space of the room. In `mail`, load the list again.

## message_rejected

Status 422. The mail server refuses to send this email, or refuses all of its recipients. `errors` has its reasons, in its own words. Nothing was sent.

**What to do:** Show the reasons. The person can correct the message and send it with the same `clientId` or a new one.

## message_too_large

Status 422. The email is above the limit of this installation, `MAX_MESSAGE_BYTES`, or above the lower limit of the mail server. `errors` states which. When an email is displayed, only its text counts, and it can also be too complex to be displayed safely. When it is sent, everything counts after encoding, which makes attachments a third larger.

**What to do:** When reading, show the header from the list, and suggest opening the email in another program. When sending, leave out attachments. Nothing was sent.

## metadata_too_large

Status 422. `metadata` is larger than 16 KB, or nested too deeply.

**What to do:** Keep large data in your own system and store only its ID here.

## not_file_uploader

Status 403. You can see the file, but only its uploader or an admin of the room can change or delete it. A folder that contains someone else's file gives this error too when it is deleted, even while that file is still being uploaded and not visible to you.

**What to do:** Show these actions only to the uploader and to admins of the room. For a folder, delete your own files in it, or ask an admin.

## not_message_author

Status 403. Only the author can edit a message. Only the author or an admin of the room can delete it.

**What to do:** Hide these actions for other people. Your backend can edit and delete any message with the server key.

## origin_not_allowed

Status 403. A browser tried to open a live connection from a page whose origin is not in `CORS_ORIGINS`.

**What to do:** Add the origin of your frontend, such as `https://app.example.com`, to `CORS_ORIGINS` of the service.

## payload_too_large

Status 413. The request body is larger than the service accepts.

**What to do:** Send less data in one request. The limit is 1 MiB, and 2 MiB for the text of an email.

## room_not_found

Status 404. The room does not exist, or the user cannot access it. Roomtree does not say which.

**What to do:** Check the ID. A path accepts only the ID that Roomtree assigned, not your own: see [Find room IDs](integration.md#find-room-ids). Then check whether the token's `roomId` is in the same space, and whether the user has a role there.

## route_not_found

Status 404. There is no such route, or it does not have this method.

**What to do:** Check the path and the method in the [OpenAPI document](api/dashboard.yaml).

## service_not_found

Status 404. The directory has no service with this name.

**What to do:** List the services with `GET /v1/services`.

## service_unavailable

Status 503. The service cannot reach its database, cannot fetch your public keys, or, in `drive`, the storage is unavailable or too slow, or a change waited more than 5 seconds for others in its room. In `chat` and `tasks`, too many lists were requested at once, by this person, by the server key or by all. The log has a warning about that, and counts repeated ones. In `mail`, too many messages or attachments are waiting to be prepared, sent or saved.

**What to do:** Try again after a moment. If it continues, check the database, `JWT_JWKS_URL`, the storage of `drive` and the logs.

## size_mismatch

Status 422. The content is longer or shorter than the `size` announced for the file, or `Content-Length` differs from it. Nothing was stored.

**What to do:** Send exactly the announced file. If its size has changed, create a new file with the right `size`.

## space_cannot_be_private

Status 422. The request makes a space private.

**What to do:** Create a private room in the space instead.

## space_full

Status 422. With this file, the space would exceed its storage limit, `MAX_SPACE_BYTES`. Files that are still being uploaded count too.

**What to do:** Delete files that are no longer needed, or raise the limit. Your backend can read the used space with `GET /v1/spaces/{id}/usage`.

## task_not_found

Status 404. The task does not exist, was deleted, or is in a room that the user cannot access. The answer does not say which.

**What to do:** Check the ID, and check that the person is a member of the room.

## token_expired

Status 401. The `exp` time of the user token has passed.

**What to do:** Get a new token from your backend and repeat the request.

## token_room_not_found

Status 403. The room in `roomId` does not exist or was deleted, and the token cannot create it.

**What to do:** Check `roomId`. To create a space, issue a new token with a `role`. An ID assigned by Roomtree cannot be used again after its room is deleted.

## too_many_attachments

Status 422. A task can have at most 100 attachments. The entry in `errors` states the limit.

**What to do:** Detach something first, or create another task.

## too_many_open_rooms

Status 422. Only in `refused` on a [live connection](chat.md#live-messages), which can have 50 open rooms.

**What to do:** Close the rooms that are no longer on the screen.

## unsupported_media_type

Status 415. The body has a content type other than JSON.

**What to do:** Send JSON with `Content-Type: application/json`.

## user_deleted

Status 403. The user was deleted, but their token is still valid.

**What to do:** To bring them back, create them again with `PUT /v1/users/{userId}`. This restores the user without any roles: they need a new token with `role`, or to be added to a room again.

## user_disabled

Status 403. The user is blocked in the whole installation.

**What to do:** To unblock them, send `PUT /v1/users/{userId}` with their `name` and `"disabled": false`. The request replaces the profile, so send `email` and `avatarUrl` too, or they are cleared.

## user_not_found

Status 404. There is no user with this ID, or they were deleted.

**What to do:** Check that it is the `sub` value from your tokens, URL-encoded. Create the user with `PUT /v1/users/{userId}`.

## user_not_in_space

Status 422. An admin tried to add someone who has no access to any room in the space. The answer is the same when the person does not exist.

**What to do:** Issue the person a token with a `role`, or add them from your backend with the server key.

## validation_failed

Status 400. A field or a query parameter is missing, unknown or has a wrong value.

**What to do:** Correct the fields listed in `errors`.
