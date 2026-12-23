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

/** A problem that stands in for a response which did not come from Roomtree, such as a proxy's. */
function unexpectedResponse(status: number): Response {
  const problem = {
    type: 'urn:roomtree:error:unexpected_response',
    title: 'The response did not come from Roomtree',
    status,
    code: 'unexpected_response',
    requestId: '',
  };
  return new Response(JSON.stringify(problem), { status, headers: { 'content-type': PROBLEM } });
}

/** Returns a replacement for a response that breaks the contract, or `undefined` to keep it. */
function checkResponse(response: Response): Response | undefined {
  const type = mediaType(response);
  if (!response.ok) return type === PROBLEM ? undefined : unexpectedResponse(response.status);
  if (response.status === 204 || type === 'application/json') return undefined;
  return unexpectedResponse(502);
}

/**
 * Creates a client for one service. A call returns `{ data }` or `{ error }`, where `error` is a
 * problem with a stable `code`. It throws when there is no response, when the response is a
 * redirect, or when `token` throws. A response that something other than Roomtree sent, such as a
 * proxy, becomes an `error` with the code `unexpected_response`.
 */
export function createRoomtree(options: RoomtreeOptions): Roomtree {
  const { baseUrl, token, serverKey, fetch } = options;
  const client = createClient<paths>({
    baseUrl,
    // fetch strips only Authorization on redirect, so the server key would reach another origin.
    redirect: 'error',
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
