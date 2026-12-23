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

export const UNIQUE_VIOLATION = '23505';
export const FOREIGN_KEY_VIOLATION = '23503';
