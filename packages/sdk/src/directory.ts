import type { Upload, UploadResult } from './drive.js';
import type { File, Problem } from './drive-schema.js';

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
  /** For example `input.files`, or the result of `filesFromEvent`. */
  files: Iterable<ChosenFile | FileWithPath>;
  onProgress?: ((progress: DirectoryProgress) => void) | undefined;
}

export interface FailedFile extends FileWithPath {
  /** What drive answered, or an `Error` without an answer, also after `signal` was aborted. */
  error: Problem | Error;
}

export interface DirectoryResult {
  uploaded: File[];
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
    readonly items: Iterable<{ readonly kind: string; webkitGetAsEntry(): Entry | null }>;
  } | null;
  readonly target?: { readonly files?: Iterable<ChosenFile> | null } | null;
}

/**
 * The files of a `drop` event, or of the `change` event of an `<input type="file">`, with those in
 * dropped directories. Call it in the event handler, before any `await`: afterwards the browser no
 * longer gives access to them. Rejects when a file or directory cannot be read.
 */
export async function filesFromEvent(event: object): Promise<FileWithPath[]> {
  const { dataTransfer, target } = event as FileEvent;
  // Not `getAsFileSystemHandle`: Chrome leaves out names such as `12:30.png` there, without an error.
  const entries = [...(dataTransfer?.items ?? [])].flatMap((item) =>
    item.kind === 'file' ? (item.webkitGetAsEntry() ?? []) : [],
  );
  const files = dataTransfer
    ? (await Promise.all(entries.map(filesOf))).flat()
    : [...(target?.files ?? [])].map(withPath);
  return files.filter(({ path }) => !SYSTEM_FILES.includes(path.split('/').at(-1) as string));
}

async function filesOf(entry: Entry): Promise<FileWithPath[]> {
  if (!entry.isDirectory) {
    const file = await new Promise<ChosenFile>((resolve, reject) => entry.file(resolve, reject));
    return [{ file, path: entry.fullPath.slice(1) }];
  }
  const reader = entry.createReader();
  const files: FileWithPath[] = [];
  while (true) {
    // Browsers give a limited number at a time, and an empty list at the end.
    const batch = await new Promise<Entry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (!batch.length) return files;
    // Not `push(...)`, which fails for a very large directory.
    for (const file of (await Promise.all(batch.map(filesOf))).flat()) files.push(file);
  }
}

function withPath(item: ChosenFile | FileWithPath): FileWithPath {
  return 'file' in item ? item : { file: item, path: item.webkitRelativePath || item.name };
}

/** Sends every file with `send`, and collects what became of them. */
export async function uploadDirectory(
  send: (upload: Upload) => Promise<UploadResult>,
  { files, onProgress, ...options }: DirectoryUpload,
): Promise<DirectoryResult> {
  const entries = [...files].map(withPath);
  const totalBytes = entries.reduce((sum, { file }) => sum + file.size, 0);
  const uploaded: File[] = [];
  const failed: FailedFile[] = [];
  let sentBytes = 0;
  const report = () =>
    onProgress?.({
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
    let result: UploadResult | { data?: undefined; error: Error };
    try {
      result = await send({
        ...options,
        file,
        name,
        folderPath,
        onProgress: (progress) => {
          count(progress.sentBytes);
          report();
        },
      });
    } catch (error) {
      result = { error: error instanceof Error ? error : new Error(String(error)) };
    }
    if (result.data) {
      uploaded.push(result.data);
    } else {
      count(0);
      failed.push({ file, path, error: result.error });
    }
    report();
  }

  const waiting = entries.values();
  // Every worker takes the next file from the same iterator.
  const work = async () => {
    for (const entry of waiting) await upload(entry);
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  return { uploaded, failed };
}
