import createClient, { type Client } from 'openapi-fetch';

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
export function checkResponse(response: Response): Response | undefined {
  const type = mediaType(response);
  if (!response.ok) return type === PROBLEM ? undefined : unexpectedResponse(response);
  if (response.status === 204 || type === 'application/json') return undefined;
  return unexpectedResponse(response);
}

const requests = new WeakMap<ReadableStream, Request>();

/**
 * Keeps a request for as long as someone reads its response. In Node.js, the `signal` of a request
 * does nothing any more once the request was garbage collected, even while its response is loading.
 */
export function keepRequest(request: Request, { body }: Response): void {
  if (body) requests.set(body, request);
}

/** The header that identifies the caller, with a token from `options.token` or the server key. */
export async function credentials(options: RoomtreeOptions): Promise<Record<string, string>> {
  const { token, serverKey } = options;
  return {
    ...(token && { authorization: `Bearer ${await token()}` }),
    ...(serverKey && { 'x-roomtree-key': serverKey }),
  };
}

/** Creates a client for the routes in `Paths`. See `createRoomtree` for its behavior. */
export function createTypedClient<Paths extends object>(options: RoomtreeOptions): Client<Paths> {
  const { baseUrl, fetch } = options;
  const client = createClient<Paths>({
    baseUrl,
    // Redirects are not followed: fetch strips only Authorization, so the server key would leak.
    redirect: 'manual',
    ...(fetch && { fetch }),
  });
  client.use({
    async onRequest({ request }) {
      for (const [name, value] of Object.entries(await credentials(options))) {
        request.headers.set(name, value);
      }
      return request;
    },
    onResponse({ request, response, options: { parseAs } }) {
      keepRequest(request, response);
      const isFile = response.ok && mediaType(response) === 'application/octet-stream';
      // Whoever does not ask for JSON expects the content of a file.
      return isFile && parseAs !== 'json' ? undefined : checkResponse(response);
    },
  });
  return client;
}
