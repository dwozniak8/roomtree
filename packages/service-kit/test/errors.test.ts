import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { handleError } from '../src/errors.js';
import { busy } from '../src/places.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function server() {
  const lines: unknown[] = [];
  const log = { warn: (data: { refused?: number }) => lines.push(data.refused ?? 'first') };
  const request = { log, raw: {}, server: { log, server: {} } } as unknown as FastifyRequest;
  const reply = { code: () => reply, header: () => reply, serializer: () => reply, send: () => {} };
  Object.assign(reply, { request });
  const refuse = (times: number) => {
    for (let n = 0; n < times; n += 1) {
      handleError(busy(), request, reply as unknown as FastifyReply);
    }
  };
  return { lines, refuse };
}

test('the log has the first refusal, and then how many more there were', () => {
  const [one, other] = [server(), server()];
  one.refuse(500);
  other.refuse(1);
  expect([one.lines, other.lines]).toEqual([['first'], ['first']]);
  vi.advanceTimersByTime(10_000);
  expect([one.lines, other.lines]).toEqual([['first', 499], ['first']]);
  one.refuse(3);
  vi.advanceTimersByTime(10_000);
  expect(one.lines).toEqual(['first', 499, 'first', 2]);
});
