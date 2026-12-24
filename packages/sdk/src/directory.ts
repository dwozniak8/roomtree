import { notify } from './callback.js';
import type { Upload, UploadResult } from './drive.js';
import type { File, Problem } from './drive-schema.js';
import { TEMPORARY } from './send.js';

/** How many files are sent at once. */
const CONCURRENCY = 4;
/** Written by operating systems into every directory that a person has opened. */
const SYSTEM_FILES = ['.DS_Store', 'Thumbs.db'];

export interface FileWithPath {
  file: Blob;
  /** The folders and the name, separated by `/`, such as `Photos/2026/beach.jpg`. */
  path: string;
}

/** A `File` from `<input type="file">`. With `webkitdirectory`, browsers also set its path. */
export type ChosenFile = Blob & { readonly name: string; readonly webkitRelativePath?: string };

export interface DirectoryProgress {
  /** Falls when a transfer fails, because it then starts from the beginning. */
  sentBytes: number;
  totalBytes: number;
  uploadedFiles: number;
  failedFiles: number;
  totalFiles: number;
}

export interface DirectoryUpload
  extends Pick<Upload, 'roomId' | 'folderId' | 'signal' | 'retries' | 'retryDelayMs'> {
  /** For example `input.files`, the result of `filesFromEvent`, or `failed` of an earlier upload. */
  files: Iterable<ChosenFile | FileWithPath | FailedFile>;
  onProgress?: ((progress: DirectoryProgress) => void) | undefined;
}

export interface UploadedFile {
  path: string;
  id: string;
  /** Null if the file is stored, but the connection failed before its details arrived. */
  data: File | null;
}

export interface FailedFile {
  /** Undefined for a dropped file or directory that the browser could not read. */
  file: Blob | undefined;
  path: string;
  /** What drive answered, or an `Error` without an answer, also after `signal` was aborted. */
  error: Problem | Error;
}

export interface DirectoryResult {
  uploaded: UploadedFile[];
  /** Pass it as `files` to try these again. */
  failed: FailedFile[];
}

// The parts of the browser's types that are used here. The types of Node.js do not have them.
interface Entry {
  readonly isDirectory: boolean;
  /** Starts with `/`. */
  readonly fullPath: string;
  file(resolve: (file: ChosenFile) => void, reject: (error: Error) => void): void;
  createReader(): {
    readEntries(resolve: (entries: Entry[]) => void, reject: (error: Error) => void): void;
  };
}
interface FileEvent {
  readonly dataTransfer?: {
    readonly items: Iterable<{
      readonly kind: string;
      webkitGetAsEntry(): Entry | null;
      getAsFile(): ChosenFile | null;
    }>;
  } | null;
  readonly target?: { readonly files?: Iterable<ChosenFile> | null } | null;
}

/**
 * The files of a `drop` event, or of the `change` event of an `<input type="file">`, with those in
 * dropped directories. Call it in the event handler, before any `await`: afterwards the browser no
 * longer gives access to them. A file or directory that cannot be read has an `error` and no `file`.
 */
export async function filesFromEvent(event: object): Promise<(FileWithPath | FailedFile)[]> {
  const { dataTransfer, target } = event as FileEvent;
  // Not `getAsFileSystemHandle`: Chrome leaves out names such as `12:30.png` there, without an error.
  const dropped = [...(dataTransfer?.items ?? [])].flatMap((item) => {
    if (item.kind !== 'file') return [];
    const entry = item.webkitGetAsEntry();
    if (entry) return filesOf(entry);
    // For example a file that did not come from a disk.
    const file = item.getAsFile();
    return file ? withPath(file) : unreadable('', 'The browser gave no access to the file');
  });
  const files = dataTransfer
    ? (await Promise.all(dropped)).flat()
    : [...(target?.files ?? [])].map(withPath);
  return files.filter(({ path }) => !SYSTEM_FILES.includes(path.split('/').at(-1) as string));
}

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

const unreadable = (path: string, error: unknown): FailedFile => ({
  file: undefined,
  path,
  error: toError(error),
});

async function filesOf(entry: Entry): Promise<(FileWithPath | FailedFile)[]> {
  const path = entry.fullPath.slice(1);
  const files: (FileWithPath | FailedFile)[] = [];
  try {
    if (!entry.isDirectory) {
      const file = await new Promise<ChosenFile>((resolve, reject) => entry.file(resolve, reject));
      return [{ file, path }];
    }
    const reader = entry.createReader();
    while (true) {
      // Browsers give a limited number at a time, and an empty list at the end.
      const batch = await new Promise<Entry[]>((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!batch.length) return files;
      // Not `push(...)`, which fails for a very large directory.
      for (const file of (await Promise.all(batch.map(filesOf))).flat()) files.push(file);
    }
  } catch (error) {
    // What was found in the directory until then is still sent.
    return [...files, unreadable(path, error)];
  }
}

function withPath<T extends FileWithPath | FailedFile>(item: ChosenFile | T): FileWithPath | T {
  return 'file' in item ? item : { file: item, path: item.webkitRelativePath || item.name };
}

const canBeSent = (item: FileWithPath | FailedFile): item is FileWithPath =>
  item.file !== undefined;

const NO_ACCESS = ['room_not_found', 'folder_not_found'];

const isNoAccess = ({ status, code }: Problem) =>
  status === 401 || status === 403 || NO_ACCESS.includes(code);

/** Called while a file is uploaded. */
export interface UploadSteps {
  announced(): void;
  /** Drive has the content, but its details are still to be loaded. */
  stored(id: string): void;
}

/** The error of a file that was deleted or changed after it had been chosen. */
async function readError(file: Blob): Promise<Error | undefined> {
  try {
    await file.slice(0, 1).arrayBuffer();
    return undefined;
  } catch (error) {
    return toError(error);
  }
}

/** Sends every file with `send`, and collects what became of them. */
export async function uploadDirectory(
  send: (upload: Upload, steps: UploadSteps) => Promise<UploadResult>,
  { files, onProgress, ...options }: DirectoryUpload,
): Promise<DirectoryResult> {
  const entries = [...files].map(withPath);
  const sendable = entries.filter(canBeSent);
  const totalBytes = sendable.reduce((sum, { file }) => sum + file.size, 0);
  const uploaded: UploadedFile[] = [];
  const failed = entries.filter((entry): entry is FailedFile => !canBeSent(entry));
  let sentBytes = 0;
  let stopped: Problem | Error | undefined;
  const report = () =>
    notify(onProgress, {
      sentBytes,
      totalBytes,
      uploadedFiles: uploaded.length,
      failedFiles: failed.length,
      totalFiles: entries.length,
    });

  async function upload({ file, path }: FileWithPath): Promise<void> {
    let sentOfFile = 0;
    const count = (bytes: number) => {
      sentBytes += bytes - sentOfFile;
      sentOfFile = bytes;
    };
    const folderPath = path.split('/');
    const name = folderPath.pop();
    let isAnnounced = false;
    let storedId: string | undefined;
    let result: UploadResult | { data?: undefined; error: Error };
    try {
      result = await send(
        {
          ...options,
          file,
          name,
          folderPath,
          onProgress: (progress) => {
            count(progress.sentBytes);
            report();
          },
        },
        {
          announced: () => {
            isAnnounced = true;
          },
          stored: (id) => {
            storedId = id;
          },
        },
      );
    } catch (error) {
      result = { error: toError(error) };
    }
    const id = result.data?.id ?? storedId;
    if (id !== undefined) {
      count(file.size);
      uploaded.push({ path, id, data: result.data ?? null });
    } else if (result.error) {
      count(0);
      let { error } = result;
      if (error instanceof Error) {
        // Without an answer, it is either this file or the connection.
        const ownError = name ? await readError(file) : error;
        if (ownError) error = ownError;
        else stopped ??= error;
      } else if (isNoAccess(error) || (!isAnnounced && TEMPORARY.includes(error.status))) {
        // A temporary answer to the content may be about this file, for example its size.
        stopped ??= error;
      }
      failed.push({ file, path, error });
    }
    report();
  }

  const waiting = sendable.values();
  // Every worker takes the next file from the same iterator.
  const work = async () => {
    for (const entry of waiting) {
      await upload(entry);
      if (stopped) return;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  if (stopped) for (const { file, path } of waiting) failed.push({ file, path, error: stopped });
  report();
  return { uploaded, failed };
}
