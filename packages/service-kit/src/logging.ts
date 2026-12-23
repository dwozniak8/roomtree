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
  // Fastify's messages can contain the URL; its codes do not.
  const code = 'code' in error ? error.code : undefined;
  const isFastify = typeof code === 'string' && code.startsWith('FST_');
  return {
    type: error.name,
    message: isFastify ? code : isQuery ? 'Failed query' : error.message,
    ...(isQuery && { query: error.query }),
    ...('code' in error && { code: error.code }),
    // Only the frames, because the first lines of a stack repeat the message.
    stack: error.stack?.match(/^ {4}at .+$/gm)?.join('\n') ?? '',
    ...(error.cause !== undefined && { cause: describeError(error.cause) }),
  };
}

/**
 * Pino copies an error's raw message into `msg` when no message is given. Drizzle's messages
 * contain the query parameters, so the safe message from `describeError` is passed instead.
 */
export const hooks = {
  logMethod(this: unknown, args: unknown[], method: (...args: unknown[]) => void) {
    const [first] = args;
    const error =
      first instanceof Error
        ? first
        : typeof first === 'object' &&
            first !== null &&
            'err' in first &&
            first.err instanceof Error
          ? first.err
          : undefined;
    // Pino also copies the raw message when `undefined` is passed as the message.
    if (!error || args[1] !== undefined) return method.apply(this, args);
    const entry = first instanceof Error ? { err: first } : first;
    return method.apply(this, [entry, describeError(error).message]);
  },
};

export const serializers = {
  err: describeError,
  // The route pattern, because a URL can contain user IDs.
  req: (request: FastifyRequest) => ({
    method: request.method,
    route: request.routeOptions?.url,
  }),
};
