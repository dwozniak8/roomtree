import type { FastifyRequest } from '@roomtree/service-kit';

export type Log = FastifyRequest['log'];

const KB = 1024;
const MB = 1024 * KB;

/** Times and limits of live connections. Tests use others. */
export const LIVE = {
  /** How long a new connection may stay without `authenticate`. */
  authenticateMs: 10_000,
  /** Between two pings. A connection without an answer until the next one is closed. */
  pingMs: 30_000,
  /** How long a client may take to answer that the connection ends. */
  closeMs: 10_000,
  /** The same for a stranger, whose token was not accepted yet. */
  strangerCloseMs: 1_000,
  /** The same while the service stops, which has to be done within 8 seconds. */
  stopMs: 3_000,
  /** How often the connection for notices is checked. */
  probeMs: 15_000,

  maxMessageBytes: 16 * KB,
  maxRooms: 50,
  /** In one replica. A person has one connection for each window and device. */
  maxPerPerson: 20,
  /** With an accepted token, also those that are about to end. */
  maxConnections: 10_000,
  /** Connections that have not sent anything yet. After that, the oldest one has to go. */
  maxSilent: 1_000,
  /**
   * All connections without an accepted token. They have places of their own, so that nobody can
   * take those of others without one. After a restart, many wait here for their token to be checked.
   */
  maxStrangers: 5_000,
  /** What may wait for one client. */
  maxWaitingBytes: MB,
  /** When this much waits for all clients together, much less may wait for each. */
  maxTotalBytes: 128 * MB,
  reducedWaitingBytes: 64 * KB,

  /**
   * How much work uses the databases at once. Together this is less than the ten connections of a
   * pool, so that requests always find one.
   */
  tokensAtOnce: 3,
  roomsAtOnce: 3,
  countsAtOnce: 2,
  /** Changes of one room that wait. With more, its clients have to ask for what they missed. */
  maxChanges: 1_000,
  /** Changes of one room that are loaded together. The other rooms have a turn after that. */
  changesPerTurn: 100,
  /** Unread counts of a room are sent at most this often because of new messages. */
  countMs: 1_000,
  /** The wait after a failure, which doubles up to the second number. */
  retryMs: [1_000, 10_000] as readonly [number, number],
};
export type LiveOptions = typeof LIVE;

/** Logs a problem that repeats for as long as it lasts, but only the first time in 30 seconds. */
export function createFailureLog(log: Log): (err: unknown, message: string) => void {
  const logged = new Map<string, number>();
  return (err, message) => {
    if (Date.now() - (logged.get(message) ?? 0) < 30_000) return;
    logged.set(message, Date.now());
    log.error({ err }, message);
  };
}
