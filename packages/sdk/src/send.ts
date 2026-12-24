import { checkResponse, credentials, keepRequest, type RoomtreeOptions } from './client.js';
import type { File, Problem } from './drive-schema.js';

/** Statuses after which a request is repeated. */
export const TEMPORARY = [408, 429, 502, 503, 504];

interface SendOptions {
  signal: AbortSignal | undefined;
  onProgress: (sentBytes: number) => void;
}

/** The part of XMLHttpRequest that is used here. The types of Node.js do not have it. */
interface Xhr {
  readonly upload: { onprogress: ((event: { loaded: number }) => void) | null };
  readonly status: number;
  readonly responseText: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  getResponseHeader(name: string): string | null;
  send(body: Blob): void;
  abort(): void;
}

/** Sends the content of a file once. Throws when there is no complete response. */
export async function sendContent(
  options: RoomtreeOptions,
  id: string,
  content: Blob,
  { signal, onProgress }: SendOptions,
): Promise<{ data?: File; error?: Problem }> {
  const url = `${options.baseUrl.replace(/\/+$/, '')}/v1/files/${encodeURIComponent(id)}/content`;
  const headers = await credentials(options);
  const { XMLHttpRequest } = globalThis as { XMLHttpRequest?: new () => Xhr };
  // Only XMLHttpRequest reports the progress of an upload.
  const response = XMLHttpRequest
    ? await sendWithXhr(new XMLHttpRequest(), url, headers, content, { signal, onProgress })
    : await sendWithFetch(
        options.fetch ?? fetch,
        new Request(url, {
          method: 'PUT',
          headers,
          body: content,
          redirect: 'manual',
          ...(signal && { signal }),
        }),
      );
  const checked = checkResponse(response) ?? response;
  const body = await checked.json();
  if (!checked.ok) return { error: body as Problem };
  onProgress(content.size);
  return { data: body as File };
}

async function sendWithFetch(
  send: (request: Request) => Promise<Response>,
  request: Request,
): Promise<Response> {
  const response = await send(request);
  keepRequest(request, response);
  return response;
}

function sendWithXhr(
  xhr: Xhr,
  url: string,
  headers: Record<string, string>,
  content: Blob,
  { signal, onProgress }: SendOptions,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = () => xhr.abort();
    const settle = (run: () => void) => () => {
      signal?.removeEventListener('abort', abort);
      run();
    };
    xhr.upload.onprogress = ({ loaded }) => onProgress(loaded);
    xhr.onload = settle(() => {
      const type = xhr.getResponseHeader('content-type');
      resolve(
        new Response(xhr.responseText, {
          status: xhr.status,
          ...(type && { headers: { 'content-type': type } }),
        }),
      );
    });
    xhr.onerror = settle(() => reject(new TypeError('The connection failed')));
    xhr.onabort = settle(() => reject(signal?.reason ?? new Error('The upload was aborted')));
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    signal?.addEventListener('abort', abort);
    if (signal?.aborted) reject(signal.reason);
    else xhr.send(content);
  });
}
