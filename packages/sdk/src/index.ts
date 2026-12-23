import createClient, { type Client } from 'openapi-fetch';
import type { paths } from './schema.js';

export type { Member, Problem, paths, Room, Service, User } from './schema.js';

interface CommonOptions {
  /** Address of a Roomtree service, such as `https://chat.example.com`. */
  baseUrl: string;
  /** Replaces the global `fetch`. */
  fetch?: ((request: Request) => Promise<Response>) | undefined;
}

/** A client uses either a user token or the server key, never both. */
export type RoomtreeOptions = CommonOptions &
  (
    | {
        /**
         * Returns a user token from your backend. It is called before every request, so cache the
         * token and renew it shortly before it expires.
         */
        token?: (() => string | Promise<string>) | undefined;
        serverKey?: undefined;
      }
    | {
        token?: undefined;
        /** Full access to every space. Only for your backend; never send it to a browser. */
        serverKey?: string | undefined;
      }
  );

export type Roomtree = Client<paths>;

const PROBLEM = 'application/problem+json';

/** The media type of a response, without its parameters such as `charset`. */
function mediaType(response: Response): string {
  return response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
}

/**
 * A problem that stands in for a response which did not come from Roomtree, such as a proxy's, or
 * for a redirect. The status is kept only for 4xx and 5xx; `Response` rejects any other status.
 */
function unexpectedResponse(original: Response): Response {
  const { status, headers } = original;
  const kept = status >= 400 && status <= 599 ? status : 502;
  const problem = {
    type: 'urn:roomtree:error:unexpected_response',
    title: 'The response did not come from Roomtree',
    status: kept,
    code: 'unexpected_response',
    requestId: '',
  };
  const replacement = new Headers({ 'content-type': PROBLEM });
  const retryAfter = headers.get('retry-after');
  if (retryAfter) replacement.set('retry-after', retryAfter);
  original.body?.cancel().catch(() => {});
  return new Response(JSON.stringify(problem), { status: kept, headers: replacement });
}

/** Returns a replacement for a response that breaks the contract, or `undefined` to keep it. */
function checkResponse(response: Response): Response | undefined {
  const type = mediaType(response);
  if (!response.ok) return type === PROBLEM ? undefined : unexpectedResponse(response);
  if (response.status === 204 || type === 'application/json') return undefined;
  return unexpectedResponse(response);
}

/**
 * Creates a client for one service. A call returns `{ data }` or `{ error }`, where `error` is a
 * problem with a stable `code`. It throws when there is no complete, valid response, or when
 * `token` throws.
 * A redirect, or a response that something other than Roomtree sent, such as a proxy, becomes an
 * `error` with the code `unexpected_response`. A redirect usually means that `baseUrl` is wrong,
 * for example `http` instead of `https`.
 */
export function createRoomtree(options: RoomtreeOptions): Roomtree {
  const { baseUrl, token, serverKey, fetch } = options;
  const client = createClient<paths>({
    baseUrl,
    // Redirects are not followed: fetch strips only Authorization, so the server key would leak.
    redirect: 'manual',
    ...(fetch && { fetch }),
  });
  client.use({
    async onRequest({ request }) {
      if (token) request.headers.set('authorization', `Bearer ${await token()}`);
      if (serverKey) request.headers.set('x-roomtree-key', serverKey);
      return request;
    },
    onResponse({ response }) {
      return checkResponse(response);
    },
  });
  return client;
}
