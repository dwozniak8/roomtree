import type { Client } from 'openapi-fetch';
import { notify } from './callback.js';
import type { Message, paths } from './chat-schema.js';
import type { Work } from './live-work.js';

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
  ) {}

  /** The service sends every change after `lastNumber` from now on. */
  opened(lastNumber: number): void {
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
      while (!this.#isClosed && this.#isBehind()) await this.#loadPage();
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

  async #loadPage(): Promise<void> {
    const isFirst = this.#synced === undefined;
    this.#isDoubtful = false;
    const query = isFirst
      ? { limit: PAGE }
      : { limit: PAGE_OF_CHANGES, changedAfter: this.#synced as number };
    const loaded = await this.work.load((signal) => this.#list(query, signal), {
      isNeeded: () => !this.#isClosed,
      // Someone waits for the first messages.
      isUrgent: isFirst,
    });
    if (!loaded) return;
    if ('code' in loaded) {
      this.end(loaded.code);
      return;
    }
    const { items, nextCursor, lastNumber } = loaded.data;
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
    const oldest = this.#oldest;
    if (oldest === undefined || !this.hasOlder || this.#isClosed) return;
    const { data, error } = await this.#list({ limit: PAGE, cursor: oldest }, undefined);
    if (this.#isClosed) return;
    if (!data) throw new Error(error?.code);
    this.#keep(data.items);
    this.#setOldest(data.items, data.nextCursor);
    this.#show();
  }

  #list(
    query: { limit: number; cursor?: number; changedAfter?: number },
    signal: AbortSignal | undefined,
  ) {
    return this.chat.GET('/v1/rooms/{id}/messages', {
      params: { path: { id: this.roomId }, query },
      ...(signal && { signal }),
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
