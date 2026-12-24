import { readFileSync } from 'node:fs';
import { runService } from '@roomtree/service-kit';
import { handleCoreEvent } from './cleanup.js';
import { migrationsFolder } from './migrations.js';
import { taskRoutes } from './routes.js';

const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const { version } = JSON.parse(manifest) as { version: string };

await runService({
  name: 'tasks',
  version,
  database: { migrationsFolder, migrateCommand: 'roomtree-tasks-migrate' },
  routes: taskRoutes,
  onEvent: handleCoreEvent,
});
