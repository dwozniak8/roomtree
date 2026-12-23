import { CoreError, type CoreErrorCode, isUnavailable, isUnstorableText } from '@roomtree/core';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { z } from 'zod';

type KitErrorCode =
  | 'ambiguous_credentials'
  | 'author_not_allowed'
  | 'bad_request'
  | 'credentials_required'
  | 'empty_message'
  | 'internal_error'
  | 'invalid_server_key'
  | 'invalid_token'
  | 'mention_without_access'
  | 'message_deleted'
  | 'message_not_found'
  | 'not_message_author'
  | 'payload_too_large'
  | 'route_not_found'
  | 'service_unavailable'
  | 'token_expired'
  | 'unsupported_media_type'
  | 'validation_failed';

export type ErrorCode = CoreErrorCode | KitErrorCode;

/** Every error a client can receive. A new code in `core` does not compile until it is here. */
export const ERRORS: Record<ErrorCode, { status: number; title: string }> = {
  ambiguous_credentials: { status: 400, title: 'Send either a user token or a server key' },
  author_not_allowed: { status: 403, title: 'Only the server key can set an author' },
  bad_request: { status: 400, title: 'The request is malformed' },
  contains_private_rooms: {
    status: 409,
    title: 'The branch contains private rooms you cannot access',
  },
  credentials_required: { status: 401, title: 'The credentials this route needs are missing' },
  empty_message: { status: 422, title: 'A message needs text or metadata' },
  external_id_conflict: { status: 409, title: 'The external ID is already in use' },
  external_id_not_allowed: { status: 403, title: 'Only the server key can set an external ID' },
  insufficient_role: { status: 403, title: 'Your role in this room does not allow this' },
  internal_error: { status: 500, title: 'Unexpected server error' },
  invalid_server_key: { status: 401, title: 'The server key is not valid' },
  invalid_token: { status: 401, title: 'The user token is not valid' },
  membership_not_found: { status: 404, title: 'This person is not a direct member of the room' },
  mention_without_access: { status: 422, title: 'A mentioned person has no access to the room' },
  message_deleted: { status: 409, title: 'The message has been deleted' },
  message_not_found: { status: 404, title: 'The message does not exist or is not accessible' },
  metadata_too_large: { status: 422, title: 'Metadata exceeds 16 KB' },
  not_message_author: { status: 403, title: 'Only the author can do this to the message' },
  payload_too_large: { status: 413, title: 'The request body is too large' },
  room_not_found: { status: 404, title: 'The room does not exist or is not accessible' },
  route_not_found: { status: 404, title: 'There is no such route' },
  service_not_found: { status: 404, title: 'The service is not in the directory' },
  service_unavailable: { status: 503, title: 'A dependency is unavailable, try again later' },
  space_cannot_be_private: { status: 422, title: 'A space cannot be private' },
  token_expired: { status: 401, title: 'The user token has expired' },
  token_room_not_found: { status: 403, title: 'The room in the token does not exist' },
  unsupported_media_type: { status: 415, title: 'Send the request body as application/json' },
  user_deleted: { status: 403, title: 'The user has been deleted' },
  user_disabled: { status: 403, title: 'The user is disabled' },
  user_not_found: { status: 404, title: 'The user does not exist' },
  user_not_in_space: { status: 422, title: 'This person has no access to any room in the space' },
  validation_failed: { status: 400, title: 'The request does not match the schema' },
};

export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.int(),
    code: z.string(),
    requestId: z.string(),
    errors: z.array(z.object({ field: z.string(), message: z.string() })).optional(),
  })
  .meta({ id: 'Problem' });

type FieldErrors = z.infer<typeof problemSchema>['errors'];

/** An expected failure raised by a service. `core` raises its own `CoreError`. */
export class HttpError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = 'HttpError';
    this.code = code;
  }
}

export function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const code = codeOf(error);
  if (ERRORS[code].status >= 500) request.log.error({ err: error }, code);
  // Tells the adopter why a token was refused. The client only gets the code.
  if (code === 'invalid_token' && error instanceof Error && error.cause instanceof Error) {
    request.log.info({ reason: error.cause.message }, code);
  }
  return sendProblem(reply, code, fieldErrors(error));
}

export function handleNotFound(_request: FastifyRequest, reply: FastifyReply) {
  return sendProblem(reply, 'route_not_found');
}

function sendProblem(reply: FastifyReply, code: ErrorCode, errors?: FieldErrors) {
  const { status, title } = ERRORS[code];
  if (status === 401) reply.header('www-authenticate', 'Bearer');
  const body = {
    type: `urn:roomtree:error:${code}`,
    title,
    status,
    code,
    requestId: reply.request.id,
    ...(errors && { errors }),
  };
  // Serialized here, so that no response schema of the route applies to it.
  return reply
    .code(status)
    .header('content-type', 'application/problem+json')
    .serializer((payload: unknown) => JSON.stringify(payload))
    .send(body);
}

function codeOf(error: unknown): ErrorCode {
  // Anything else thrown, such as a string, is a bug of ours.
  if (!(error instanceof Error)) return 'internal_error';
  if (error instanceof CoreError || error instanceof HttpError) return error.code;
  if (hasZodFastifySchemaValidationErrors(error)) return 'validation_failed';
  if (isUnavailable(error)) return 'service_unavailable';
  if (isUnstorableText(error)) return 'bad_request';
  // What remains with a 4xx status comes from Fastify itself.
  const { statusCode = 500 } = error as FastifyError;
  if (statusCode < 400 || statusCode >= 500) return 'internal_error';
  if (statusCode === 413) return 'payload_too_large';
  if (statusCode === 415) return 'unsupported_media_type';
  return 'bad_request';
}

function fieldErrors(error: unknown): FieldErrors {
  if (!(error instanceof Error) || !hasZodFastifySchemaValidationErrors(error)) return undefined;
  return error.validation.map((issue) => ({
    field: issue.instancePath.split('/').filter(Boolean).join('.'),
    message: issue.message ?? 'Invalid value',
  }));
}
