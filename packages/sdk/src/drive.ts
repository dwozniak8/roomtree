import type { Client } from 'openapi-fetch';
import { createTypedClient, type RoomtreeOptions } from './client.js';
import type { File, Problem, paths } from './drive-schema.js';
import { sendContent } from './send.js';

export type { RoomtreeOptions } from './client.js';
export type { File, Member, Problem, paths, Room, User } from './drive-schema.js';

export interface Upload {
  /** The room that gets the file, as an ID assigned by Roomtree. */
  roomId: string;
  /** For example a `File` from `<input type="file">`. */
  file: Blob & { readonly name?: string };
  /** Defaults to the name of `file`. */
  name?: string | undefined;
  /** Defaults to the type of `file`. */
  contentType?: string | undefined;
  /** SHA-256 of the content in hexadecimal. If given, drive refuses other content. */
  sha256?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Called while the content is sent. It starts again from 0 when the transfer is repeated. Outside
   * a browser it is called only at the end.
   */
  onProgress?: ((progress: { sentBytes: number; totalBytes: number }) => void) | undefined;
  /** Stops the upload. The returned promise then rejects with the reason. */
  signal?: AbortSignal | undefined;
  /** How often a request is repeated after a temporary failure. 3 by default. */
  retries?: number | undefined;
  /** The pause before the first repetition. It doubles every time. 1000 by default. */
  retryDelayMs?: number | undefined;
}

export type UploadResult = { data: File; error?: undefined } | { data?: undefined; error: Problem };

export interface Drive extends Client<paths> {
  /**
   * Announces a file and sends its content. Temporary failures are repeated. When the upload fails
   * for good, the announced file is deleted again, unless drive has said that its content is stored
   * and only loading the file failed. Returns `{ data }` or `{ error }`, like every
   * call, and throws when the connection still fails after the last repetition.
   */
  uploadFile(upload: Upload): Promise<UploadResult>;
}

/** Creates a client for `drive`. It behaves like the one of `createRoomtree`. */
export function createDrive(options: RoomtreeOptions): Drive {
  const client = createTypedClient<paths>(options);
  return Object.assign(client, {
    uploadFile: (upload: Upload) => uploadFile(client, options, upload),
  });
}

async function uploadFile(
  client: Client<paths>,
  options: RoomtreeOptions,
  upload: Upload,
): Promise<UploadResult> {
  const { roomId, file, name = file.name, sha256, metadata, onProgress, signal } = upload;
  const contentType = upload.contentType ?? file.type;
  if (!name) throw new TypeError('The file has no name, so `name` is required');
  const announced = await repeat(upload, () =>
    client.POST('/v1/rooms/{id}/files', {
      params: { path: { id: roomId } },
      body: {
        name,
        size: file.size,
        ...(contentType && { contentType }),
        ...(sha256 && { sha256 }),
        ...(metadata && { metadata }),
      },
      ...(signal && { signal }),
    }),
  );
  if (!announced.data) return announced;
  const path = { id: announced.data.id };
  let result: UploadResult | undefined;
  let isStored = false;
  try {
    result = await repeat(upload, () =>
      sendContent(options, path.id, file, {
        signal,
        onProgress: (sentBytes) => onProgress?.({ sentBytes, totalBytes: file.size }),
      }),
    );
    // An earlier attempt succeeded, but its answer was lost.
    if (result.error?.code === 'file_already_uploaded') {
      isStored = true;
      result = await repeat(upload, () => client.GET('/v1/files/{id}', { params: { path } }));
      return result;
    }
    return result;
  } finally {
    // Otherwise the space stays reserved for a day. If this fails too, that is what happens.
    if (!result?.data && !isStored) {
      await client.DELETE('/v1/files/{id}', { params: { path } }).catch(() => {});
    }
  }
}

const TEMPORARY = [408, 429, 502, 503, 504];

type Answer<T> = { data?: T | undefined; error?: Problem | undefined };

/** Repeats a request after a lost connection and after a temporary error. */
async function repeat<T>(
  { retries = 3, retryDelayMs = 1_000, signal }: Upload,
  request: () => Promise<Answer<T>>,
): Promise<{ data: T; error?: undefined } | { data?: undefined; error: Problem }> {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    const isLast = attempt >= retries;
    try {
      const { data, error } = await request();
      if (!error) return { data: data as T };
      if (isLast || !TEMPORARY.includes(error.status)) return { error };
    } catch (error) {
      signal?.throwIfAborted();
      if (isLast) throw error;
    }
    await pause(retryDelayMs * 2 ** attempt, signal);
  }
}

/** Waits, but not longer than until `signal` is aborted. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}
