import { createLocalJWKSet, createRemoteJWKSet, errors, type JWTVerifyGetKey } from 'jose';
import { HttpError } from './errors.js';

const REFRESH_AFTER_MS = 10 * 60_000;
const RETRY_AFTER_MS = 30_000;
const RETRY_WITHOUT_KEYS_AFTER_MS = 1_000;

/**
 * Finds a token's key in the adopter's JWKS. `jose` fetches the keys and tells how long they
 * may be used; this decides when to fetch, so that a failing endpoint is neither flooded nor
 * confused with a bad key. Early refreshes let the service outlast an outage.
 */
export function remoteKeys(
  url: URL,
  maxStaleSeconds: number,
  onFailure: (error: unknown) => void,
): JWTVerifyGetKey {
  const maxStaleMs = maxStaleSeconds * 1000;
  const refreshAfterMs = Math.min(REFRESH_AFTER_MS, maxStaleMs / 2);
  const remote = createRemoteJWKSet(url, { cacheMaxAge: maxStaleMs });
  let local: JWTVerifyGetKey | undefined;
  let failure: unknown;
  let attemptedAt = Number.NEGATIVE_INFINITY;
  let pending: Promise<void> | undefined;

  async function load(): Promise<void> {
    attemptedAt = Date.now();
    try {
      await remote.reload();
      const keys = remote.jwks();
      if (!keys) throw new Error('The JWKS is missing');
      local = createLocalJWKSet(keys);
      failure = undefined;
    } catch (error) {
      failure = error;
      onFailure(error);
    }
  }

  /** Never rejects. Requests that need new keys at the same time share one fetch. */
  function refresh(): Promise<void> {
    pending ??= load().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  const mayFetch = (afterMs: number) =>
    pending !== undefined || Date.now() - attemptedAt >= afterMs;

  return async (header, token) => {
    if (!remote.fresh) {
      if (mayFetch(RETRY_WITHOUT_KEYS_AFTER_MS)) await refresh();
    } else if (mayFetch(refreshAfterMs)) {
      void refresh();
    }
    if (!local || !remote.fresh) throw new HttpError('service_unavailable', { cause: failure });
    try {
      return await local(header, token);
    } catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
      if (mayFetch(RETRY_AFTER_MS)) await refresh();
      // The new key may be behind the failing endpoint, so the token is not known to be invalid.
      if (failure) throw new HttpError('service_unavailable', { cause: failure });
      return local(header, token);
    }
  };
}
