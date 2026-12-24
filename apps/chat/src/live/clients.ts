import type { CloseCode, CloseReason, ServerMessage } from './protocol.js';

/** A message as it is sent. Everyone who gets it shares the content. */
export interface Payload {
  data: Buffer;
  /** For how many clients it waits. */
  waiting: number;
}

export const payloadOf = (message: ServerMessage): Payload => ({
  data: Buffer.from(JSON.stringify(message)),
  waiting: 0,
});

/** A connection after its token was accepted. */
export interface Client {
  readonly userId: string;
  readonly spaceId: string;
  /** The rooms it has open. */
  readonly rooms: Set<string>;
  /** False as soon as it begins to end. */
  readonly isOpen: boolean;
  send(payload: Payload): void;
  end(code: CloseCode, reason: CloseReason): void;
}

type People = ReadonlyMap<string, ReadonlySet<Client>>;
const NOBODY: People = new Map();

/** Who is connected to this replica. */
export function createClients() {
  const people = new Map<string, Set<Client>>();
  const spaces = new Map<string, Map<string, Set<Client>>>();
  return {
    add(client: Client): void {
      const { userId, spaceId } = client;
      const space = spaces.get(spaceId) ?? new Map<string, Set<Client>>();
      spaces.set(spaceId, space);
      for (const map of [people, space])
        map.set(userId, (map.get(userId) ?? new Set()).add(client));
    },
    remove(client: Client): void {
      const { userId, spaceId } = client;
      const space = spaces.get(spaceId);
      for (const map of [people, space]) {
        const own = map?.get(userId);
        own?.delete(client);
        if (!own?.size) map?.delete(userId);
      }
      if (!space?.size) spaces.delete(spaceId);
    },
    all: () => [...people.values()].flatMap((own) => [...own]),
    ofPerson: (userId: string) => [...(people.get(userId) ?? [])],
    /** The people in a space, with their connections there. */
    inSpace: (spaceId: string): People => spaces.get(spaceId) ?? NOBODY,
  };
}
export type Clients = ReturnType<typeof createClients>;
