import type { FastifyRequest } from 'fastify';

export interface ErrorDescription {
  type: string;
  message: string;
  stack: string;
  [key: string]: unknown;
}

/**
 * Describes an error without the data it carries: Drizzle puts query parameters in the
 * message, PostgreSQL puts row values in `detail`, and `jose` attaches the token's claims.
 */
export function describeError(error: unknown): ErrorDescription {
  if (!(error instanceof Error)) return { type: typeof error, message: '', stack: '' };
  const isQuery = 'query' in error;
  return {
    type: error.name,
    message: isQuery ? 'Failed query' : error.message,
    ...(isQuery && { query: error.query }),
    ...('code' in error && { code: error.code }),
    // Only the frames, because the first lines of a stack repeat the message.
    stack: error.stack?.match(/^ {4}at .+$/gm)?.join('\n') ?? '',
    ...(error.cause !== undefined && { cause: describeError(error.cause) }),
  };
}

export const serializers = {
  err: describeError,
  // The route pattern, because a URL can contain user IDs.
  req: (request: FastifyRequest) => ({
    method: request.method,
    route: request.routeOptions?.url,
  }),
};
