import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Set by `acceptRawBody`. */
    rawBody?: boolean;
  }
}

/**
 * Lets the routes that are added to `app` afterwards take a body of any type and size. It is not
 * read: the handler gets it as the stream `request.raw`. Call it in a plugin of its own, so that
 * the other routes still accept only JSON.
 */
export function acceptRawBody(app: FastifyInstance): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_request, _payload, done) => done(null));
  app.addHook('onRoute', ({ config }) => {
    if (config) config.rawBody = true;
  });
}
