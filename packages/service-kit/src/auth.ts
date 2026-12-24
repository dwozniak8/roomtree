import { createHash, timingSafeEqual } from 'node:crypto';
import { type Actor, type Database, type Identity, resolveIdentity } from '@roomtree/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { HttpError } from './errors.js';
import { CLOCK_TOLERANCE_SECONDS, createTokenVerifier } from './tokens.js';

/**
 * Who may call a route:
 * - `public`: anyone
 * - `user`: a user token
 * - `server`: the server key
 * - `any`: either of them
 */
export type Access = 'public' | 'user' | 'server' | 'any';

export interface Identified {
  identity: Identity;
  /** The `exp` of the token, in milliseconds since the Unix epoch. */
  expiresAt: number;
  /** Requests are accepted a little longer, because clocks differ. */
  acceptedUntil: number;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Checks a user token that did not come in a header. Throws the same errors as a request. */
    identify(token: string): Promise<Identified>;
  }
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    /** Set on every route that is not `public`. */
    actor: Actor;
    /** Set only for a user token. */
    identity: Identity | null;
  }
}

/** Authenticates every route added afterwards. A route without `config.access` is refused. */
export function addAuthentication(app: FastifyInstance, db: Database, config: Config): void {
  const verifyToken = createTokenVerifier(config, (err) =>
    app.log.warn({ err }, 'Could not fetch the JWKS'),
  );
  app.decorate('identify', async (token: string) => {
    const claims = await verifyToken(token);
    return {
      identity: await resolveIdentity(db, claims),
      expiresAt: claims.exp * 1000,
      acceptedUntil: (claims.exp + CLOCK_TOLERANCE_SECONDS) * 1000,
    };
  });
  const actors = new WeakMap<FastifyRequest, Actor>();

  app.decorateRequest('identity', null);
  // Reading the actor of a public route is a programming error, so there is no default.
  app.decorateRequest('actor', {
    getter(this: FastifyRequest) {
      const actor = actors.get(this);
      if (!actor) throw new Error('A public route has no actor');
      return actor;
    },
  });

  app.addHook('onRoute', (route) => {
    if (!route.config?.access) throw new Error(`${route.url}: config.access is required`);
  });

  app.addHook('onRequest', async (request) => {
    const access = request.routeOptions.config.access;
    if (request.is404 || access === 'public') return;
    const { authorization } = request.headers;
    const key = request.headers['x-roomtree-key'];
    if (authorization !== undefined && key !== undefined) {
      throw new HttpError('ambiguous_credentials');
    }
    if (key !== undefined && access !== 'user') {
      if (!isServerKey(String(key), config.serverKeyHashes)) {
        throw new HttpError('invalid_server_key');
      }
      actors.set(request, { kind: 'server' });
      return;
    }
    const token = bearerOf(request);
    if (!token || access === 'server') throw new HttpError('credentials_required');
    ({ identity: request.identity } = await app.identify(token));
    actors.set(request, request.identity.actor);
  });
}

/** The identity on a route with `access: 'user'`. */
export function identityOf(request: FastifyRequest): Identity {
  if (!request.identity) throw new Error('The route does not require a user token');
  return request.identity;
}

/**
 * The token on a route with `access: 'user'`, for calling another service as the same person. Keep it
 * out of logs and errors, and send it only to an address from the configuration.
 */
export function tokenOf(request: FastifyRequest): string {
  const token = bearerOf(request);
  if (!token) throw new Error('The route does not require a user token');
  return token;
}

const bearerOf = ({ headers }: FastifyRequest) =>
  headers.authorization?.match(/^Bearer +(\S+)$/i)?.[1];

function isServerKey(key: string, hashes: Buffer[]): boolean {
  const actual = createHash('sha256').update(key).digest();
  // Compares with every hash, so the time does not depend on which one matches.
  return hashes.filter((hash) => timingSafeEqual(hash, actual)).length > 0;
}
