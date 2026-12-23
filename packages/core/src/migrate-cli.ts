#!/usr/bin/env node
import { createDatabase } from './db.js';
import { migrate } from './migrate.js';

const url = process.env.CORE_DATABASE_URL;
if (!url) {
  console.error('CORE_DATABASE_URL is required');
  process.exit(1);
}

const db = createDatabase(url);
try {
  await migrate(db);
  console.log('The core schema is up to date');
} finally {
  await db.$client.end();
}
