import { createLocalJWKSet, createRemoteJWKSet, errors, type JWTVerifyGetKey } from 'jose';
import { HttpError } from './errors.js';

const REFRESH_AFTER_MS = 10 * 60_000;
const RETRY_AFTER_MS = 30_000;

/**
 * Finds a token's key in the adopter's JWKS. `jose` caches the keys for `maxStaleSeconds`.
 * Refreshing them earlier, in the background, lets the service outlast an endpoint failure.
 */
export function remoteKeys(url: URL, maxStaleSeconds: number): JWTVerifyGetKey {
  const remote = createRemoteJWKSet(url, {
    cacheMaxAge: maxStaleSeconds * 1000,
    cooldownDuration: RETRY_AFTER_MS,
  });
  let refreshedAt = Date.now();
  let failedAt = Number.NEGATIVE_INFINITY;

  return async (header, token) => {
    if (remote.fresh && Date.now() - refreshedAt >= REFRESH_AFTER_MS) {
      refreshedAt = Date.now();
      remote.reload().catch(() => {
        failedAt = Date.now();
      });
    }
    // `jose` limits refetching for unknown keys only after a success, so failures are limited here.
    const cached = remote.fresh && Date.now() - failedAt < RETRY_AFTER_MS && remote.jwks();
    try {
      return await (cached ? createLocalJWKSet(cached) : remote)(header, token);
    } catch (cause) {
      const isAnswer =
        cause instanceof errors.JWKSNoMatchingKey ||
        cause instanceof errors.JWKSMultipleMatchingKeys ||
        cause instanceof errors.JOSENotSupported;
      if (isAnswer) throw cause;
      failedAt = Date.now();
      throw new HttpError('service_unavailable', { cause });
    }
  };
}
