import type { TokenClaims } from '@roomtree/core';
import { errors, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Config } from './config.js';
import { HttpError } from './errors.js';
import { remoteKeys } from './keys.js';
import { avatarUrl, email, externalId, name, role, userId } from './schemas.js';

const ALGORITHMS = ['RS256', 'ES256', 'EdDSA'];
const AUDIENCE = 'roomtree';
export const CLOCK_TOLERANCE_SECONDS = 30;

// Backends often send null for a value they do not have.
const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((value) => value ?? undefined);

const claimsSchema = z.object({
  sub: userId,
  roomId: externalId,
  name,
  iat: z.number().nonnegative(),
  exp: z.number(),
  role: optional(role),
  roomName: optional(name),
  email: optional(email),
  avatarUrl: optional(avatarUrl),
});

export type VerifyToken = (token: string) => Promise<TokenClaims & { exp: number }>;

export function createTokenVerifier(
  config: Pick<Config, 'jwtIssuer' | 'jwtKeys' | 'jwksMaxStaleSeconds'>,
  onKeyFailure: (error: unknown) => void,
): VerifyToken {
  const { jwtKeys } = config;
  const algorithms = 'url' in jwtKeys ? ALGORITHMS : [jwtKeys.alg];
  const getKey: JWTVerifyGetKey =
    'url' in jwtKeys
      ? remoteKeys(jwtKeys.url, config.jwksMaxStaleSeconds, onKeyFailure)
      : async () => jwtKeys.publicKey;

  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, getKey, {
        algorithms,
        issuer: config.jwtIssuer,
        audience: AUDIENCE,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['exp', 'iat'],
      });
      const claims = claimsSchema.parse(payload);
      if (claims.iat > Date.now() / 1000 + CLOCK_TOLERANCE_SECONDS) {
        throw new errors.JWTInvalid('"iat" claim is in the future');
      }
      return claims;
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      if (cause instanceof errors.JWTExpired) throw new HttpError('token_expired', { cause });
      // Anything else is the token's fault: jose and zod errors, but also RangeError and TypeError
      // from hostile headers or unusable keys.
      throw new HttpError('invalid_token', { cause });
    }
  };
}
