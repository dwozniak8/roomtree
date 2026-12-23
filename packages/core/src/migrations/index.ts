import { init } from './0001-init.js';

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

/** Append only. A released migration must never change. */
export const migrations: readonly Migration[] = [{ id: 1, name: 'init', sql: init }];
