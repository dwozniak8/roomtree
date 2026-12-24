import { CoreError, type CoreErrorCode, isUnavailable, isUnstorableText } from '@roomtree/core';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { z } from 'zod';

type KitErrorCode =
  | 'ambiguous_credentials'
  | 'attachment_not_found'
  | 'attachment_unavailable'
  | 'author_not_allowed'
  | 'bad_request'
  | 'change_refused'
  | 'checksum_mismatch'
  | 'client_id_conflict'
  | 'content_missing'
  | 'credentials_required'
  | 'drive_not_connected'
  | 'drive_unavailable'
  | 'empty_message'
  | 'file_already_uploaded'
  | 'file_not_found'
  | 'file_too_large'
  | 'folder_name_taken'
  | 'folder_not_found'
  | 'internal_error'
  | 'invalid_assignee'
  | 'invalid_folder_move'
  | 'invalid_link'
  | 'invalid_range'
  | 'invalid_server_key'
  | 'invalid_token'
  | 'mail_server_unavailable'
  | 'mailbox_address_taken'
  | 'mailbox_login_failed'
  | 'mailbox_not_found'
  | 'mailbox_unavailable'
  | 'mention_without_access'
  | 'message_deleted'
  | 'message_not_found'
  | 'message_rejected'
  | 'message_too_large'
  | 'not_file_uploader'
  | 'not_message_author'
  | 'payload_too_large'
  | 'origin_not_allowed'
  | 'route_not_found'
  | 'service_unavailable'
  | 'size_mismatch'
  | 'space_full'
  | 'task_not_found'
  | 'token_expired'
  | 'too_many_attachments'
  | 'too_many_open_rooms'
  | 'unsupported_media_type'
  | 'validation_failed';

export type ErrorCode = CoreErrorCode | KitErrorCode;

/** Every error a client can receive. A new code in `core` does not compile until it is here. */
export const ERRORS: Record<ErrorCode, { status: number; title: string }> = {
  ambiguous_credentials: { status: 400, title: 'Send either a user token or a server key' },
  attachment_not_found: { status: 404, title: 'The message has no such attachment' },
  attachment_unavailable: { status: 422, title: 'An attachment is missing or not accessible' },
  author_not_allowed: { status: 403, title: 'Only the server key can set an author' },
  bad_request: { status: 400, title: 'The request is malformed' },
  change_refused: { status: 422, title: 'The mail server refuses this change' },
  checksum_mismatch: { status: 422, title: 'The content does not match the announced checksum' },
  client_id_conflict: { status: 409, title: 'The clientId belongs to a different message' },
  contains_private_rooms: {
    status: 409,
    title: 'The branch contains private rooms you cannot access',
  },
  content_missing: { status: 404, title: 'The storage has lost the content of this file' },
  credentials_required: { status: 401, title: 'The credentials this route needs are missing' },
  drive_not_connected: { status: 422, title: 'This installation is not connected to drive' },
  drive_unavailable: { status: 503, title: 'The drive service does not answer as it should' },
  empty_message: { status: 422, title: 'A message needs text, attachments or metadata' },
  external_id_conflict: { status: 409, title: 'The external ID is already in use' },
  external_id_not_allowed: { status: 403, title: 'Only the server key can set an external ID' },
  file_already_uploaded: { status: 409, title: 'The file already has its content' },
  file_not_found: { status: 404, title: 'The file does not exist or is not accessible' },
  file_too_large: { status: 422, title: 'The file is larger than this installation allows' },
  folder_name_taken: { status: 409, title: 'There is already a folder with this name' },
  folder_not_found: { status: 404, title: 'The folder does not exist or is not accessible' },
  insufficient_role: { status: 403, title: 'Your role in this room does not allow this' },
  internal_error: { status: 500, title: 'Unexpected server error' },
  invalid_assignee: { status: 422, title: 'This person cannot be assigned in this room' },
  invalid_folder_move: {
    status: 422,
    title: 'The folder would be inside itself or more than 32 levels deep',
  },
  invalid_link: { status: 403, title: 'The link is not valid or has expired' },
  invalid_range: { status: 416, title: 'The requested range is outside the file' },
  invalid_server_key: { status: 401, title: 'The server key is not valid' },
  invalid_token: { status: 401, title: 'The user token is not valid' },
  mail_server_unavailable: { status: 503, title: 'The mail server does not answer as it should' },
  mailbox_address_taken: { status: 409, title: 'The address already belongs to a mailbox' },
  mailbox_login_failed: { status: 422, title: 'The mail server refuses the username or password' },
  mailbox_not_found: { status: 404, title: 'The mailbox does not exist or is not accessible' },
  mailbox_unavailable: { status: 503, title: 'The stored password of the mailbox does not work' },
  membership_not_found: { status: 404, title: 'This person is not a direct member of the room' },
  mention_without_access: { status: 422, title: 'A mentioned person has no access to the room' },
  message_deleted: { status: 409, title: 'The message has been deleted' },
  message_not_found: { status: 404, title: 'The message does not exist or is not accessible' },
  message_rejected: { status: 422, title: 'The mail server refuses to send this message' },
  message_too_large: { status: 422, title: 'The message is larger than the limit' },
  metadata_too_large: { status: 422, title: 'Metadata exceeds 16 KB' },
  not_file_uploader: {
    status: 403,
    title: 'Only the uploader or an admin can do this to the file',
  },
  not_message_author: { status: 403, title: 'Only the author can do this to the message' },
  origin_not_allowed: { status: 403, title: 'This service does not accept this origin' },
  payload_too_large: { status: 413, title: 'The request body is too large' },
  room_not_found: { status: 404, title: 'The room does not exist or is not accessible' },
  route_not_found: { status: 404, title: 'There is no such route' },
  service_not_found: { status: 404, title: 'The service is not in the directory' },
  service_unavailable: { status: 503, title: 'A dependency is unavailable, try again later' },
  size_mismatch: { status: 422, title: 'The content is not as long as announced' },
  space_cannot_be_private: { status: 422, title: 'A space cannot be private' },
  space_full: { status: 422, title: 'The file does not fit into the storage limit of the space' },
  task_not_found: { status: 404, title: 'The task does not exist or is not accessible' },
  token_expired: { status: 401, title: 'The user token has expired' },
  token_room_not_found: { status: 403, title: 'The room in the token does not exist' },
  too_many_attachments: { status: 422, title: 'The task would have too many attachments' },
  too_many_open_rooms: { status: 422, title: 'This connection has too many open rooms' },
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
  /** The fields at fault, for the client. */
  readonly errors: FieldErrors;

  constructor(code: ErrorCode, options?: ErrorOptions & { errors?: FieldErrors }) {
    super(code, options);
    this.name = 'HttpError';
    this.code = code;
    this.errors = options?.errors;
  }
}

/** Too much is waiting. Nothing is broken, so the log has only warnings about it, and few. */
export class BusyError extends HttpError {
  constructor() {
    super('service_unavailable', { cause: new Error('Too much is waiting') });
  }
}

const BUSY_LOG_MS = 10_000;
/** How many refusals of each server are not in the log yet. */
const unlogged = new WeakMap<object, number>();

/** Logs the first refusal, and then how many more there were in the next ten seconds. */
function logBusy(error: BusyError, { log, server: app }: FastifyRequest): void {
  const count = unlogged.get(app.server);
  if (count !== undefined) {
    unlogged.set(app.server, count + 1);
    return;
  }
  unlogged.set(app.server, 0);
  log.warn({ err: error }, error.code);
  setTimeout(() => {
    const refused = unlogged.get(app.server);
    unlogged.delete(app.server);
    if (refused) app.log.warn({ refused }, error.code);
  }, BUSY_LOG_MS).unref();
}

export function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  // `complete` is false when the connection closed before the whole body arrived. The error then
  // looks like a lost connection to a dependency, but there is nobody to answer.
  if (request.raw.destroyed && request.raw.complete === false) {
    request.log.info('upload_interrupted');
    reply.hijack();
    reply.raw.destroy();
    return;
  }
  const code = codeOf(error);
  if (error instanceof BusyError) logBusy(error, request);
  else if (ERRORS[code].status >= 500) request.log.error({ err: error }, code);
  // Tells the adopter why a token was refused. The client only gets the code.
  if (code === 'invalid_token' && error instanceof Error && error.cause instanceof Error) {
    request.log.info({ reason: error.cause.message }, code);
  }
  return sendProblem(reply, code, fieldErrors(error));
}

export function handleNotFound(_request: FastifyRequest, reply: FastifyReply) {
  return sendProblem(reply, 'route_not_found');
}

export function problemOf(code: ErrorCode, requestId: string) {
  const { status, title } = ERRORS[code];
  return { type: `urn:roomtree:error:${code}`, title, status, code, requestId };
}

function sendProblem(reply: FastifyReply, code: ErrorCode, errors?: FieldErrors) {
  const problem = problemOf(code, reply.request.id);
  const { status } = problem;
  if (status === 401) reply.header('www-authenticate', 'Bearer');
  const body = { ...problem, ...(errors && { errors }) };
  // Serialized here, so that no response schema of the route applies to it.
  return reply
    .code(status)
    .header('content-type', 'application/problem+json')
    .serializer((payload: unknown) => JSON.stringify(payload))
    .send(body);
}

/** The code that stands for an error. */
export function codeOf(error: unknown): ErrorCode {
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
  if (error instanceof HttpError) return error.errors;
  if (!(error instanceof Error) || !hasZodFastifySchemaValidationErrors(error)) return undefined;
  return error.validation.map((issue) => ({
    field: issue.instancePath.split('/').filter(Boolean).join('.'),
    message: issue.message ?? 'Invalid value',
  }));
}
