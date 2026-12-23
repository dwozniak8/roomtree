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
change. The logs of the service contain the same `requestId`. The error `validation_failed` also has
`errors`, a list of `field` and `message`.

The [SDK](../packages/sdk/README.md) has one code of its own, `unexpected_response`, for a redirect
or a response that did not come from Roomtree.

## ambiguous_credentials

Status 400. The request has both a user token and a server key.

**What to do:** Send only one of them.

## author_not_allowed

Status 403. The body contains `authorId`, which only the server key can use.

**What to do:** Leave `authorId` out. With a user token, the author is always the user of the token.

## bad_request

Status 400. The request is malformed: the body is not valid JSON, or a text contains characters that cannot be stored, such as a null character. The URL can also be at fault, when it is badly percent-encoded. A `DELETE` with `Content-Type: application/json` and no body also gives this error.

**What to do:** Correct the request. Leave out `Content-Type` when there is no body.

## contains_private_rooms

Status 409. The room you are deleting has private rooms below it that you cannot access.

**What to do:** Ask an admin of those rooms to delete them first, or delete the room from your backend with the server key.

## credentials_required

Status 401. The route needs credentials that the request does not have. Some routes accept only a user token, and some only a server key.

**What to do:** Check in the [OpenAPI document](api/dashboard.yaml) what the route accepts, and send it. A user token is sent as `Authorization: Bearer <token>`; without `Bearer` it counts as missing.

## empty_message

Status 422. After this edit, the message would have neither text nor metadata.

**What to do:** Keep one of them, or delete the message.

## external_id_conflict

Status 409. Another room already has this `externalId`.

**What to do:** Use the existing room, or choose another ID. The server key can find a space with `GET /v1/spaces?externalId=…`.

## external_id_not_allowed

Status 403. A user tried to set `externalId`.

**What to do:** Create the room from your backend with the server key, or leave the field out.

## insufficient_role

Status 403. The user can see the room, but their role does not allow this action.

**What to do:** Give them a higher role, or hide the action from them. No role lets a user delete a space: do that from your backend with the server key. [Rooms and permissions](integration.md#rooms-and-permissions) lists what each role can do.

## internal_error

Status 500. Something failed that we did not expect.

**What to do:** Find the `requestId` in the logs of the service. If it looks like a bug, open an issue without any private data.

## invalid_server_key

Status 401. The hash of the server key is not in `SERVER_KEY_HASHES`, or no hashes are set.

**What to do:** Set the variable to the SHA-256 hash of the key, not to the key itself, and restart the service.

## invalid_token

Status 401. The user token cannot be verified: a wrong signature, `iss` or `aud`, a missing or invalid claim, an `iat` in the future, or an algorithm we do not accept. With `JWT_JWKS_URL`, the cause can also be a signing key that is not in your JWKS, or a `kid` that does not match the key's.

**What to do:** Read the `reason` in the log entry with the same `requestId`, and compare the token with [the claims](integration.md#sign-user-tokens). For key problems, see [Publish your public key](integration.md#publish-your-public-key).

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

Status 404. The message does not exist, or the caller has no access to its room. Both look the same on purpose.

**What to do:** Check the ID, and that the token is for the space of the room.

## metadata_too_large

Status 422. `metadata` is larger than 16 KB, or nested too deeply.

**What to do:** Keep large data in your own system and store only its ID here.

## not_message_author

Status 403. Only the author can edit a message. Only the author or an admin of the room can delete it.

**What to do:** Hide these actions for other people. Your backend can edit and delete any message with the server key.

## payload_too_large

Status 413. The request body is larger than the service accepts.

**What to do:** Send less data in one request. The limit is 1 MiB.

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

Status 503. The service cannot reach its database, or cannot fetch your public keys.

**What to do:** Try again after a moment. If it continues, check the database, `JWT_JWKS_URL` and the logs.

## space_cannot_be_private

Status 422. The request makes a space private.

**What to do:** Create a private room in the space instead.

## token_expired

Status 401. The `exp` time of the user token has passed.

**What to do:** Get a new token from your backend and repeat the request.

## token_room_not_found

Status 403. The room in `roomId` does not exist or was deleted, and the token cannot create it.

**What to do:** Check `roomId`. To create a space, issue a new token with a `role`. An ID assigned by Roomtree cannot be used again after its room is deleted.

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
