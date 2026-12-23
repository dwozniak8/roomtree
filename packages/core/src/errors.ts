export type CoreErrorCode =
  | 'contains_private_rooms'
  | 'external_id_conflict'
  | 'external_id_not_allowed'
  | 'insufficient_role'
  | 'membership_not_found'
  | 'metadata_too_large'
  | 'room_not_found'
  | 'service_not_found'
  | 'space_cannot_be_private'
  | 'token_room_not_found'
  | 'user_deleted'
  | 'user_disabled'
  | 'user_not_found'
  | 'user_not_in_space';

/** An expected failure. Callers map `code` to a response; `core` knows nothing about HTTP. */
export class CoreError extends Error {
  readonly code: CoreErrorCode;

  constructor(code: CoreErrorCode) {
    super(code);
    this.name = 'CoreError';
    this.code = code;
  }
}

/** Drizzle wraps PostgreSQL errors, so the code sits on the cause. */
export function hasPgCode(error: unknown, code: string): boolean {
  if (!(error instanceof Error)) return false;
  return ('code' in error && error.code === code) || hasPgCode(error.cause, code);
}

const UNAVAILABLE =
  /^(08...|53300|57P0[1-3]|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/;
// `pg` gives these errors no code.
const UNAVAILABLE_MESSAGE =
  /^(Connection terminated|Client has encountered a connection error|timeout exceeded when trying to connect)/;

/** True when the database cannot be reached, as opposed to a query that failed. */
export function isUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && UNAVAILABLE.test(String(error.code))) return true;
  return UNAVAILABLE_MESSAGE.test(error.message) || isUnavailable(error.cause);
}

/** True for text PostgreSQL cannot store, such as a NUL character. */
export function isUnstorableText(error: unknown): boolean {
  return ['22021', '22P02', '22P05'].some((code) => hasPgCode(error, code));
}

export const UNIQUE_VIOLATION = '23505';
export const FOREIGN_KEY_VIOLATION = '23503';
