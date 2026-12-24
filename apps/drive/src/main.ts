import { readFileSync } from 'node:fs';
import { runService } from '@roomtree/service-kit';
import { cleanUp, handleCoreEvent } from './cleanup.js';
import { driveVariables } from './config.js';
import { connect } from './connect.js';
import { migrationsFolder } from './migrations.js';
import { driveRoutes } from './routes.js';

const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const { version } = JSON.parse(manifest) as { version: string };

await runService({
  name: 'drive',
  version,
  database: { migrationsFolder, migrateCommand: 'roomtree-drive-migrate' },
  variables: driveVariables,
  connect,
  routes: driveRoutes,
  onEvent: handleCoreEvent,
  task: { intervalMs: 10_000, run: (db, { storage }, signal) => cleanUp(db, storage, signal) },
});
