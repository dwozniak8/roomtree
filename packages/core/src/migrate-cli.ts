#!/usr/bin/env node
import { createDatabase } from './db.js';
import { migrate } from './migrate.js';

/**
 * The reason of the innermost cause, because Drizzle's own message only quotes the failed query.
 * It never contains the connection string or the password.
 */
function reason(error: unknown): string {
  let cause = error;
  while (cause instanceof Error && cause.cause) cause = cause.cause;
  if (!(cause instanceof Error)) return String(cause);
  const { code } = cause as NodeJS.ErrnoException;
  // When every address of a host refuses, Node.js reports an AggregateError without a message.
  const first =
    cause instanceof AggregateError ? (cause.errors[0] as Error | undefined) : undefined;
  const message = cause.message || first?.message || cause.name;
  return code ? `${message} (${code})` : message;
}

const url = process.env.CORE_DATABASE_URL;
if (!url) {
  console.error('CORE_DATABASE_URL is required');
  process.exit(1);
}

const db = createDatabase(url);
try {
  await migrate(db);
  console.log('The core schema is up to date');
} catch (error) {
  console.error(`The migration failed: ${reason(error)}`);
  process.exitCode = 1;
} finally {
  await db.$client.end();
}
