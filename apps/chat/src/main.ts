import { readFileSync } from 'node:fs';
import { runService } from '@roomtree/service-kit';
import { handleCoreEvent } from './cleanup.js';
import { migrationsFolder } from './migrations.js';
import { chatRoutes } from './routes.js';

const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const { version } = JSON.parse(manifest) as { version: string };

await runService({
  name: 'chat',
  version,
  database: { migrationsFolder, migrateCommand: 'roomtree-chat-migrate' },
  routes: chatRoutes,
  onEvent: handleCoreEvent,
});
