import type { Readable } from 'node:stream';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { HttpError, StartupError } from '@roomtree/service-kit';
import type { DriveConfig } from './config.js';

// The only module that talks to the storage. It uses five operations, because S3-compatible
// products differ most in everything beyond them.

export type StorageSettings = DriveConfig['storage'];

/** The first and the last byte, counted from 0. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface Storage {
  /** Checks that the bucket can be used, and creates it if it is missing. */
  prepare(): Promise<void>;
  /**
   * Stores exactly `size` bytes. Rejects with the error of `body` or the reason of `signal`, if one
   * of them ended the transfer.
   */
  put(key: string, size: number, body: Readable, signal: AbortSignal): Promise<void>;
  /** Null when there is no such object. */
  get(key: string, range: ByteRange | undefined, signal: AbortSignal): Promise<Readable | null>;
  /** Deleting an object that does not exist is not an error. */
  delete(key: string): Promise<void>;
}

/** How long the storage may take to start answering. Sending and receiving content takes longer. */
const TIMEOUT_MS = 10_000;

const ignore = () => {};
// Without a logger, the SDK writes some warnings to the console, where they are not JSON.
const logger = { trace: ignore, debug: ignore, info: ignore, warn: ignore, error: ignore };

const statusOf = (error: unknown) =>
  error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;

const unavailable = (cause: unknown) => new HttpError('service_unavailable', { cause });

export function createStorage(
  settings: StorageSettings,
  { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {},
): Storage {
  const { endpoint, region, bucket: Bucket, forcePathStyle, accessKeyId } = settings;
  const { secretAccessKey } = settings;
  // Every running transfer holds a connection. With the SDK's limit of 50, a few slow downloads
  // would block everyone.
  const agent = { keepAlive: true, maxSockets: Number.POSITIVE_INFINITY };
  const client = new S3Client({
    ...(endpoint && { endpoint }),
    region,
    forcePathStyle,
    credentials: { accessKeyId, secretAccessKey },
    // The newer default is not accepted by every S3-compatible storage.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: 5_000, httpAgent: agent, httpsAgent: agent },
    logger,
  });

  /** Gives the storage a limited time to start answering. */
  async function answer<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('The storage did not answer in time')),
      timeoutMs,
    );
    try {
      return await send(controller.signal);
    } catch (error) {
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      clearTimeout(timer);
    }
  }

  const findBucket = () =>
    answer((abortSignal) => client.send(new HeadBucketCommand({ Bucket }), { abortSignal }));

  async function createBucket(): Promise<void> {
    try {
      await answer((abortSignal) =>
        client.send(new CreateBucketCommand({ Bucket }), { abortSignal }),
      );
    } catch (error) {
      // Another replica was faster.
      if (nameOf(error) === 'BucketAlreadyOwnedByYou') return;
      // This can be someone else's bucket, or one that a replica is creating at this moment.
      if (nameOf(error) === 'BucketAlreadyExists') {
        const isUsable = await findBucket().then(
          () => true,
          () => false,
        );
        if (isUsable) return;
      }
      throw new StartupError(
        `The bucket "${Bucket}" does not exist and could not be created (${nameOf(error)}). ` +
          'Create it, or check S3_BUCKET and the permissions of the credentials.',
      );
    }
  }

  return {
    async prepare() {
      try {
        await findBucket();
      } catch (error) {
        const status = statusOf(error);
        if (status === 404) return createBucket();
        if (status === 403) {
          throw new StartupError(
            `The storage refused access to the bucket "${Bucket}". ` +
              'Check S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.',
          );
        }
        if (status === 301 || status === 400) {
          throw new StartupError(
            `The storage did not accept the request for the bucket "${Bucket}". Check S3_REGION.`,
          );
        }
        throw new StartupError(
          `The storage cannot be reached (${status ?? nameOf(error)}). Check S3_ENDPOINT.`,
        );
      }
    },

    async put(Key, size, body, signal) {
      // The SDK pipes the body into the request, which does not pass on an error of the body.
      const controller = new AbortController();
      const stop = (reason: unknown) => controller.abort(reason);
      const onAbort = () => stop(signal.reason);
      body.once('error', stop);
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      try {
        await client.send(new PutObjectCommand({ Bucket, Key, Body: body, ContentLength: size }), {
          abortSignal: controller.signal,
        });
      } catch (error) {
        throw controller.signal.aborted ? controller.signal.reason : unavailable(error);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },

    async get(Key, range, signal) {
      const Range = range && `bytes=${range.start}-${range.end}`;
      try {
        const { Body } = await answer((timeout) =>
          client.send(new GetObjectCommand({ Bucket, Key, ...(Range && { Range }) }), {
            abortSignal: AbortSignal.any([timeout, signal]),
          }),
        );
        return Body as Readable;
      } catch (error) {
        if (error instanceof Error && error.name === 'NoSuchKey') return null;
        throw signal.aborted ? signal.reason : unavailable(error);
      }
    },

    async delete(Key) {
      try {
        await answer((abortSignal) =>
          client.send(new DeleteObjectCommand({ Bucket, Key }), { abortSignal }),
        );
      } catch (error) {
        // Some products answer with an error instead of a success.
        if (statusOf(error) !== 404) throw unavailable(error);
      }
    },
  };
}

/** What went wrong, without the message, which can contain the address. */
function nameOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
}
