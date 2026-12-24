import type { Actor } from '@roomtree/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { busy, createPlaces, type PlaceOptions } from './places.js';

/**
 * Waits until the request may put a large answer into memory. Use it as a `preHandler`. A request
 * that waits for a turn of another kind gives back the place it had, so that it blocks nobody.
 */
export type Turn = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * For lists whose pages are chosen by `fitting`. An answer that waits to be read needs about a
 * megabyte, so there are many places, and it takes many people who do not read to fill them. Only
 * the connections to the database limit how many pages are loaded at once.
 */
export const LISTS: TurnOptions = {
  ...{ atOnce: 60, perKey: 3, queue: 200, waitMs: 5_000 },
  sendMs: 30_000,
};
/** For things by ID that are too large together for a page. One answer can have 25 MB. */
export const LARGE_LISTS: TurnOptions = { ...LISTS, atOnce: 2, perKey: 1, queue: 20 };

export interface TurnOptions extends PlaceOptions {
  /** After this time, a client that is still not done reading is disconnected. */
  sendMs: number;
}

/** Gives back the place that a request has. */
const ends = new WeakMap<FastifyRequest, () => void>();

const keyOf = (actor: Actor) => (actor.kind === 'user' ? `user ${actor.userId}` : 'server');

/**
 * Limits how many answers are in memory at once, in total and for each person. An answer keeps its
 * place until the system has taken all of it, so clients that read slowly do not fill the memory.
 */
export function createTurns({ sendMs, ...options }: TurnOptions): Turn {
  const places = createPlaces(options);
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
