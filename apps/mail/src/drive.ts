import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createDrive as createClient, type File, type Problem } from '@roomtree/sdk/drive';
import { type ErrorCode, HttpError } from '@roomtree/service-kit';
import { validate as isUuid } from 'uuid';

/** The only type of attachment that has bytes for an email. */
export const DRIVE_FILE = 'drive.file';

export interface DriveSettings {
  url: string;
  /** How long drive can take for an answer, and for each part of a content. */
  answerMs?: number | undefined;
  /** How long all the content of a request can take. */
  contentMs?: number | undefined;
}

export interface Reference {
  type: string;
  id: string;
}

export interface NewFile {
  roomId: string;
  folderId?: string | null | undefined;
  name: string;
  contentType: string;
  size: number;
  sha256: string;
}

interface Log {
  warn(details: object, message: string): void;
}

/** Drive, as the person whose token it gets. Drive checks what they can do. */
export interface Drive {
  /** How long the content of a request can take, in each direction. */
  contentMs: number;
  /** Throws `attachment_unavailable` unless the person can load every file. */
  find(token: string, references: Reference[]): Promise<File[]>;
  /** The content of files. Each is loaded when somebody reads it, and fails unless it is complete. */
  read(token: string, files: File[]): Readable[];
  /**
   * Returns the ID of the new file. After an error there is no file, except when drive cannot be
   * reached to remove it, or when it never said which ID the file has. The log says so then.
   */
  save(token: string, file: NewFile, content: Readable, log: Log): Promise<string>;
}

/** Drive of a service that may not be connected to one. */
export function driveOf({ drive }: { drive: Drive | undefined }): Drive {
  if (!drive) throw new HttpError('drive_not_connected');
  return drive;
}

/** Problems of the person, who gets them as drive has described them. */
const PASSED_ON = [
  'file_too_large',
  'folder_not_found',
  'insufficient_role',
  'room_not_found',
  'space_full',
  'token_expired',
  'user_deleted',
  'user_disabled',
] as const satisfies ErrorCode[];

/** For a file that was there a moment ago. */
const GONE = ['file_not_found', 'content_missing'];

type Codes = Partial<Record<string, ErrorCode>>;
const WHILE_SAVING: Codes = {
  // The room was deleted during the upload, or the person has lost it.
  file_not_found: 'room_not_found',
  // The mail server gives another content than when it was measured.
  size_mismatch: 'mail_server_unavailable',
  checksum_mismatch: 'mail_server_unavailable',
};

/**
 * Calls the public API of drive. Every request goes to `url`: a redirect is an error, and the
 * addresses in the responses are not used, because the token would go there too.
 */
export function createDrive({ url, answerMs = 15_000, contentMs = 40_000 }: DriveSettings): Drive {
  const clientOf = (token: string) => createClient({ baseUrl: url, token: () => token });

  /** Makes a request whose answer is data. */
  async function ask<T>(
    request: (signal: AbortSignal) => Promise<{ data?: T; error?: Problem }>,
    codes?: Codes,
  ): Promise<T> {
    const { data, error } = await request(AbortSignal.timeout(answerMs)).catch(fail);
    if (error) throw toError(error, codes);
    return data as T;
  }

  /** Ends a request with content when drive is silent for too long, or at the deadline. */
  function patience(deadline: number) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const stop = () => clearTimeout(timer);
    const start = () => {
      stop();
      const leftMs = Math.min(answerMs, deadline - performance.now());
      timer = setTimeout(() => controller.abort(new Error('Drive takes too long')), leftMs);
    };
    /** Also when the rest of the content is not wanted any more. */
    const end = () => {
      stop();
      controller.abort();
    };
    return { signal: controller.signal, start, stop, end };
  }

  async function* load(token: string, { id, sha256 }: File, field: string, deadline: number) {
    const { signal, start, stop, end } = patience(deadline);
    const hash = createHash('sha256');
    start();
    try {
      const { data, error } = await clientOf(token)
        .GET('/v1/files/{id}/content', { params: { path: { id } }, parseAs: 'stream', signal })
        .catch(fail);
      if (GONE.includes(error?.code ?? '')) throw notAvailable([field]);
      if (error) throw toError(error);
      // The client leaves out the content of an empty file.
      const parts = (data as ReadableStream<Uint8Array> | undefined)?.getReader();
      // This ends the read that is waiting and closes the connection, whatever `fetch` does with
      // the signal: a read that never ends would keep its place for large messages. What is missing
      // then is noticed by the checksum.
      signal.addEventListener('abort', () => parts?.cancel(signal.reason).catch(() => {}));
      for (;;) {
        const { done, value } = (await parts?.read().catch(fail)) ?? { done: true };
        if (done) break;
        stop();
        hash.update(value);
        yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        start();
      }
    } finally {
      end();
    }
    // Also when the end looked regular.
    if (hash.digest('hex') !== sha256) fail(new Error('The content is not the one of the file'));
  }

  return {
    contentMs,

    async find(token, references) {
      const ids = references.map(({ type, id }) => (type === DRIVE_FILE && isUuid(id) ? id : ''));
      const known = ids.filter(Boolean);
      const { items } = known.length
        ? await ask((signal) =>
            clientOf(token).GET('/v1/files', {
              params: { query: { ids: known.join(',') } },
              signal,
            }),
          )
        : { items: [] };
      // Its uploader also sees a file whose content is still missing.
      const files = new Map(
        items.filter(({ uploadedAt }) => uploadedAt).map((file) => [file.id, file]),
      );
      const found = ids.map((id) => files.get(id.toLowerCase()));
      const missing = found.flatMap((file, index) => (file ? [] : fieldOf(index)));
      if (missing.length) throw notAvailable(missing);
      return found as File[];
    },

    read(token, files) {
      let deadline: number | undefined;
      async function* content(file: File, index: number) {
        // It begins with the first content that somebody reads.
        deadline ??= performance.now() + contentMs;
        yield* load(token, file, fieldOf(index), deadline);
      }
      return files.map((file, index) => Readable.from(content(file, index)));
    },

    async save(token, { roomId, folderId = null, ...file }, content, log) {
      const client = clientOf(token);
      const { id } = await ask((signal) =>
        client.POST('/v1/rooms/{id}/files', {
          params: { path: { id: roomId } },
          body: { ...file, folderId },
          signal,
        }),
      ).catch((err) => {
        const isAnswered = err instanceof HttpError && err.code !== 'drive_unavailable';
        if (!isAnswered) log.warn({ err, roomId }, 'file_may_be_left');
        throw err;
      });
      const path = { id };
      const { signal, start, stop, end } = patience(performance.now() + contentMs);
      let problem: unknown;
      // Drive has to be patient while the next part is loading, and mail only after that.
      async function* parts() {
        try {
          for await (const part of content) {
            start();
            yield part as Uint8Array;
            stop();
          }
        } catch (error) {
          problem = error;
          throw error;
        }
        start();
      }
      try {
        start();
        const { error } = await client
          .PUT('/v1/files/{id}/content', {
            params: { path },
            // It is sent as it is, although the client expects a text.
            body: Readable.toWeb(Readable.from(parts())) as unknown as string,
            bodySerializer: (body) => body,
            duplex: 'half',
            signal,
          })
          .catch((error) => {
            throw problem ?? unavailable(error);
          });
        if (error) throw toError(error, WHILE_SAVING);
        return id;
      } catch (error) {
        // Drive would delete it after a day, and until then its size would count.
        await ask((signal) => client.DELETE('/v1/files/{id}', { params: { path }, signal }), {
          file_not_found: 'file_not_found',
        }).catch((err) => {
          const isGone = err instanceof HttpError && err.code === 'file_not_found';
          if (!isGone) log.warn({ err, fileId: id }, 'file_not_removed');
        });
        throw error;
      } finally {
        end();
        content.destroy();
      }
    },
  };
}

function toError({ code, requestId, errors }: Problem, codes: Codes = {}): HttpError {
  const passed = codes[code] ?? PASSED_ON.find((known) => known === code);
  if (passed) return new HttpError(passed, { ...(errors && { errors }) });
  return unavailable(new Error(`Drive has answered ${code} (request ${requestId || 'unknown'})`));
}

const fieldOf = (index: number) => `attachments.${index}`;

const notAvailable = (fields: string[]) =>
  new HttpError('attachment_unavailable', {
    errors: fields.map((field) => ({ field, message: 'Not a file that you can open' })),
  });

const unavailable = (cause: unknown) => new HttpError('drive_unavailable', { cause });

function fail(cause: unknown): never {
  throw unavailable(cause);
}
