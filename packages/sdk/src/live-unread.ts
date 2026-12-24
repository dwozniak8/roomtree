import type { Client } from 'openapi-fetch';
import { notify } from './callback.js';
import type { paths, UnreadRoom } from './chat-schema.js';
import { isObject, type Work } from './live-work.js';

/** Whether this is a page of counts that leads on, and not the answer of something else. */
function isPage(data: unknown, cursor: string | undefined): boolean {
  if (!isObject(data) || !Array.isArray(data.items)) return false;
  const isRoom = (item: unknown) =>
    isObject(item) && typeof item.roomId === 'string' && Number.isInteger(item.unreadCount);
  if (!data.items.every(isRoom)) return false;
  const { nextCursor } = data;
  if (nextCursor === null) return true;
  return typeof nextCursor === 'string' && data.items.length > 0 && nextCursor !== cursor;
}

/** The rooms with something unread: a list from the service, and what came over the connection. */
export class Unread {
  #rooms = new Map<string, UnreadRoom>();
  /** What came while the list was loading. It is newer. */
  #changed: Map<string, UnreadRoom> | undefined;
  #isAgain = false;
  #isLoaded = false;

  constructor(
    private readonly chat: Client<paths>,
    private readonly work: Work,
    private readonly onUnread: (rooms: UnreadRoom[]) => void,
    private readonly isNeeded: () => boolean,
  ) {}

  set(room: UnreadRoom): void {
    this.#changed?.set(room.roomId, room);
    this.#put(room);
    if (this.#isLoaded) this.#show();
  }

  /** The room is not available any more. */
  remove(roomId: string): void {
    this.set({ roomId, unreadCount: 0, mentionCount: 0, lastNumber: 0 });
  }

  load(): void {
    this.#isAgain = true;
    if (this.#changed) return;
    const run = async () => {
      while (this.#isAgain && this.isNeeded()) {
        this.#isAgain = false;
        await this.#loadAll();
      }
      this.#changed = undefined;
    };
    void run();
  }

  async #loadAll(): Promise<void> {
    const changed = new Map<string, UnreadRoom>();
    this.#changed = changed;
    const rooms = new Map<string, UnreadRoom>();
    let cursor: string | undefined;
    do {
      const query = { limit: 200, ...(cursor && { cursor }) };
      const loaded = await this.work.load(
        (signal) => this.chat.GET('/v1/unread', { params: { query }, signal }),
        {
          isNeeded: this.isNeeded,
          isUrgent: false,
          isValid: (data) => isPage(data, cursor),
        },
      );
      if (!loaded || 'code' in loaded) return;
      for (const room of loaded.data.items) rooms.set(room.roomId, room);
      cursor = loaded.data.nextCursor ?? undefined;
    } while (cursor);
    this.#rooms = rooms;
    for (const room of changed.values()) this.#put(room);
    this.#isLoaded = true;
    this.#show();
  }

  #put(room: UnreadRoom): void {
    if (room.unreadCount) this.#rooms.set(room.roomId, room);
    else this.#rooms.delete(room.roomId);
  }

  #show(): void {
    notify(this.onUnread, [...this.#rooms.values()]);
  }
}
