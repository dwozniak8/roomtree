import type { Client } from 'openapi-fetch';
import { notify } from './callback.js';
import type { Message, paths } from './chat-schema.js';
import { isObject, LIST_MS, limited, randomDelay, UNEXPECTED, type Work } from './live-work.js';

export interface LiveRoomOptions {
  /**
   * Gets all loaded messages, in the order of their numbers, whenever something has changed.
   * Deleted messages are among them, with `deletedAt`.
   */
  onMessages: (messages: Message[]) => void;
  /**
   * The room cannot be opened, or it is not available any more. The code is `room_not_found` when
   * it was deleted or the person has lost access, or `too_many_open_rooms`. Nothing is called
   * after this.
   */
  onClosed?: ((code: string) => void) | undefined;
}

export interface LiveRoom {
  readonly roomId: string;
  /** The messages that are loaded: the newest 50, and what `loadOlder` has added. */
  readonly messages: Message[];
  /** Whether there are messages before the first one that is loaded. */
  readonly hasOlder: boolean;
  /** Loads up to 50 older messages. Throws when that fails, and can then be called again. */
  loadOlder(): Promise<void>;
  /** Stops it. No function is called after this. */
  close(): void;
}

const PAGE = 50;
const PAGE_OF_CHANGES = 200;
/** When the service goes back more often than this, the pauses grow. */
const FORGET_RESETS_MS = 5 * 60_000;

interface Query {
  limit: number;
  cursor?: number;
  changedAfter?: number;
}

/** Whether this is a page of messages that leads on, and not the answer of something else. */
function isPage(data: unknown, { cursor, changedAfter }: Query): boolean {
  if (!isObject(data) || !Array.isArray(data.items) || !Number.isInteger(data.lastNumber)) {
    return false;
  }
  const isMessage = (item: unknown) =>
    isObject(item) &&
    typeof item.id === 'string' &&
    Number.isInteger(item.number) &&
    Number.isInteger(item.changeNumber);
  if (!data.items.every(isMessage)) return false;
  if (data.nextCursor === null) return true;
  const next = Number(data.nextCursor);
  if (!data.items.length || !Number.isInteger(next)) return false;
  return changedAfter === undefined
    ? next < (cursor ?? Number.POSITIVE_INFINITY)
    : next > changedAfter;
}

/**
 * The messages of one room. Two things are known about its changes: lists had everything up to
 * `synced`, and the connection had everything after `liveFrom` up to `liveTo`. When there is a
 * hole between them, the changes after `synced` are loaded.
 */
export class Room implements LiveRoom {
  messages: Message[] = [];
  hasOlder = false;
  readonly #known = new Map<string, Message>();
  /** Messages before this number are not shown. Undefined until the first list is here. */
  #oldest: number | undefined;
  #synced: number | undefined;
  #liveFrom = 0;
  #liveTo = 0;
  /** Rises when everything is loaded again. What was asked before that does not count any more. */
  #generation = 0;
  #resets = 0;
  #resetAt = 0;
  /** Changes may be missing although the numbers do not say so. */
  #isDoubtful = false;
  #isLoading = false;
  #older: Promise<void> | undefined;
  #isClosed = false;

  constructor(
    readonly roomId: string,
    private readonly chat: Client<paths>,
    private readonly work: Work,
    private readonly options: LiveRoomOptions,
    private readonly onEnd: (room: Room) => void,
    /** Asks the service to open the room again. */
    private readonly onReset: () => void,
  ) {}

  /** The latest change that is known here. The numbers of the service never go back. */
  get lastKnown(): number {
    return Math.max(this.#synced ?? 0, this.#liveTo);
  }

  /**
   * The service sends every change after `lastNumber` from now on. `known` was the latest change
   * here when the service was asked.
   */
  opened(lastNumber: number, known: number): void {
    if (lastNumber < known) this.#reset();
    this.#liveFrom = lastNumber;
    this.#liveTo = lastNumber;
    this.load();
  }

  change(number: number, message: Message): void {
    if (number > this.#liveTo) {
      if (number > this.#liveTo + 1) this.#liveFrom = number - 1;
      this.#liveTo = number;
    }
    if (this.#keep([message])) this.#show();
    this.load();
  }

  resync(): void {
    this.#isDoubtful = true;
    this.load();
  }

  end(code: string): void {
    if (this.#isClosed) return;
    this.close();
    notify(this.options.onClosed, code);
  }

  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.hasOlder = false;
    this.onEnd(this);
  }

  loadOlder(): Promise<void> {
    this.#older ??= this.#loadOlder().finally(() => {
      this.#older = undefined;
      this.#forget();
    });
    return this.#older;
  }

  /** Loads what is missing, if anything is, until nothing is. */
  load(): void {
    if (this.#isLoading) return;
    this.#isLoading = true;
    const run = async () => {
      for (let failures = 0; !this.#isClosed && this.#isBehind(); ) {
        const before = { synced: this.#synced ?? -1, generation: this.#generation };
        await this.#loadPage();
        const isSame = this.#generation === before.generation;
        if (isSame && (this.#synced ?? -1) > before.synced) failures = 0;
        else if (!this.#isClosed && this.#isBehind()) {
          // Whatever the service answers, it is never asked again and again without a pause.
          const attempt = Math.max(failures++, this.#resets - 1);
          await this.work.pause(randomDelay(this.work.retryDelayMs, attempt));
        }
      }
      this.#isLoading = false;
    };
    void run();
  }

  #isBehind(): boolean {
    if (this.#isDoubtful || this.#synced === undefined) return true;
    if (this.#synced < this.#liveFrom) return true;
    this.#synced = Math.max(this.#synced, this.#liveTo);
    return false;
  }

  /**
   * The service has less than what is known here: its database was restored from a backup. Its
   * numbers will be used again for other changes, so nothing from before can be kept.
   */
  #reset(): void {
    this.#generation += 1;
    this.#resets = Date.now() - this.#resetAt < FORGET_RESETS_MS ? this.#resets + 1 : 1;
    this.#resetAt = Date.now();
    this.#known.clear();
    this.#oldest = undefined;
    this.#synced = undefined;
    this.#liveFrom = 0;
    this.#liveTo = 0;
    this.hasOlder = false;
    // The service leaves out the numbers that it has sent already.
    this.onReset();
  }

  async #loadPage(): Promise<void> {
    const [known, generation] = [this.lastKnown, this.#generation];
    const isFirst = this.#synced === undefined;
    this.#isDoubtful = false;
    const query = isFirst
      ? { limit: PAGE }
      : { limit: PAGE_OF_CHANGES, changedAfter: this.#synced as number };
    const loaded = await this.work.load((signal) => this.#list(query, signal), {
      isNeeded: () => !this.#isClosed && this.#generation === generation,
      isValid: (data) => isPage(data, query),
      // Someone waits for the first messages.
      isUrgent: isFirst,
    });
    if (!loaded) return;
    if ('code' in loaded) {
      this.end(loaded.code);
      return;
    }
    const { items, nextCursor, lastNumber } = loaded.data;
    if (lastNumber < known) {
      this.#reset();
      return;
    }
    const isNew = this.#keep(items);
    if (isFirst) this.#setOldest(items, nextCursor);
    if (isFirst || nextCursor === null) {
      this.#synced = lastNumber;
    } else {
      this.#synced = Number(nextCursor);
      // The other pages have to come too, also when the numbers would be enough.
      this.#isDoubtful = true;
    }
    if (isFirst || isNew) this.#show();
  }

  async #loadOlder(): Promise<void> {
    const [oldest, generation] = [this.#oldest, this.#generation];
    if (oldest === undefined || !this.hasOlder || this.#isClosed) return;
    const query = { limit: PAGE, cursor: oldest };
    const { data, error } = await limited(LIST_MS, (signal) => this.#list(query, signal));
    if (this.#isClosed || this.#generation !== generation) return;
    if (!data || !isPage(data, query)) throw new Error(error?.code ?? UNEXPECTED);
    this.#keep(data.items);
    this.#setOldest(data.items, data.nextCursor);
    this.#show();
  }

  #list(query: Query, signal: AbortSignal) {
    return this.chat.GET('/v1/rooms/{id}/messages', {
      params: { path: { id: this.roomId }, query },
      signal,
    });
  }

  /** Keeps what is newer than the known state. Returns whether that can be seen. */
  #keep(messages: Message[]): boolean {
    let isVisible = false;
    for (const message of messages) {
      const known = this.#known.get(message.id);
      if (known && known.changeNumber >= message.changeNumber) continue;
      this.#known.set(message.id, message);
      if (this.#oldest !== undefined && message.number >= this.#oldest) isVisible = true;
    }
    this.#forget();
    return isVisible;
  }

  #setOldest(items: Message[], nextCursor: string | null): void {
    this.hasOlder = nextCursor !== null;
    this.#oldest = nextCursor === null ? 0 : (items.at(-1)?.number ?? 0);
  }

  /** Changes of messages that are not loaded only matter while their page is on its way. */
  #forget(): void {
    const oldest = this.#oldest;
    if (oldest === undefined || this.#older !== undefined) return;
    for (const [id, { number }] of this.#known) if (number < oldest) this.#known.delete(id);
  }

  #show(): void {
    if (this.#isClosed) return;
    const oldest = this.#oldest ?? Number.POSITIVE_INFINITY;
    this.messages = [...this.#known.values()]
      .filter(({ number }) => number >= oldest)
      .sort((a, b) => a.number - b.number);
    notify(this.options.onMessages, this.messages);
  }
}
