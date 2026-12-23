import { createDatabase } from './db.js';
import { migrate } from './migrate.js';

export interface MigrationCommand {
  /** The environment variable with the address of the database. */
  variable: string;
  /** Whose schema it is, for messages. */
  name: string;
  /** Defaults to the migrations of `core`. */
  migrationsFolder?: string | undefined;
}

/**
 * The reason of the innermost cause, because Drizzle's own message only quotes the failed query.
 * It never contains the connection string or the password.
 */
function reason(error: unknown): string {
  let cause = error;
  while (cause instanceof Error && cause.cause && !/timeout/i.test(cause.message)) {
    cause = cause.cause;
  }
  if (!(cause instanceof Error)) return String(cause);
  const { code } = cause as NodeJS.ErrnoException;
  // When every address of a host refuses, Node.js reports an AggregateError without a message.
  const first =
    cause instanceof AggregateError ? (cause.errors[0] as Error | undefined) : undefined;
  const message = cause.message || first?.message || cause.name;
  return code ? `${message} (${code})` : message;
}

/** The main program of a migration command. */
export async function runMigrationCommand(command: MigrationCommand): Promise<void> {
  const { variable, name, migrationsFolder } = command;
  const url = process.env[variable];
  if (!url || !/^postgres(ql)?:\/\//.test(url)) {
    // The value is not repeated, because it can contain the password.
    console.error(url ? `${variable} must be a postgres:// URL` : `${variable} is required`);
    process.exitCode = 1;
    return;
  }
  const db = createDatabase(url);
  try {
    await migrate(db, migrationsFolder);
    console.log(`The ${name} schema is up to date`);
  } catch (error) {
    console.error(`The migration failed: ${reason(error)}`);
    process.exitCode = 1;
  } finally {
    await db.$client.end();
  }
}
