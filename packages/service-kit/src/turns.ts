import type { Actor } from '@roomtree/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { busy, createPlaces, type KeyOptions, type PlaceOptions } from './places.js';

/**
 * Waits until the request may put a large answer into memory. Use it as a `preHandler`. A request
 * that waits for a turn of another kind gives back the place it had, so that it blocks nobody.
 */
export type Turn = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * For lists whose pages are chosen by `fitting`. An answer that waits to be read needs about a
 * megabyte, so there are many places, and it takes many people who do not read to fill them. Only
 * the connections to the database limit how many pages are loaded at once. The server key stands
 * for a backend that loads lists for many people, but it always leaves places for others.
 */
export const LISTS: TurnOptions = {
  ...{ atOnce: 60, perKey: 3, queue: 200, waitMs: 5_000 },
  server: { perKey: 20, queue: 200 },
  sendMs: 30_000,
};
/**
 * For things by ID that are too large together for a page. One answer can have 25 MB, so there are
 * few places. Requests wait for longer than an answer can keep its place: a few people who do not
 * read only delay the others.
 */
export const LARGE_LISTS: TurnOptions = {
  ...{ atOnce: 4, perKey: 1, queue: 20, waitMs: 15_000 },
  server: { perKey: 2, queue: 20 },
  sendMs: 10_000,
};

export interface TurnOptions extends Omit<PlaceOptions, 'special'> {
  server: KeyOptions;
  /** After this time, a client that is still not done reading is disconnected. */
  sendMs: number;
}

/** Gives back the place that a request has. */
const ends = new WeakMap<FastifyRequest, () => void>();

const SERVER = 'server';
const keyOf = (actor: Actor) => (actor.kind === 'user' ? `user ${actor.userId}` : SERVER);

/**
 * Limits how many answers are in memory at once, in total and for each person. An answer keeps its
 * place until the system has taken all of it, so clients that read slowly do not fill the memory.
 */
export function createTurns({ sendMs, server, ...options }: TurnOptions): Turn {
  const places = createPlaces({ ...options, special: { [SERVER]: server } });
  return async (request, reply) => {
    ends.get(request)?.();
    const { socket } = request.raw;
    const { release } = await places.take(keyOf(request.actor));
    const end = () => {
      clearTimeout(timer);
      socket.off('close', end);
      release();
    };
    const timer = setTimeout(() => {
      socket.destroy();
      end();
    }, sendMs);
    ends.set(request, end);
    reply.raw.once('close', end);
    // Also this one: when a client sends several requests at once and leaves, only the answer to
    // the first of them is closed.
    socket.once('close', end);
    if (socket.destroyed) {
      end();
      throw busy();
    }
  };
}
