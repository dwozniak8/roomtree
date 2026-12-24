import { readFileSync } from 'node:fs';
import { runService } from '@roomtree/service-kit';
import { mailVariables } from './config.js';
import { connect } from './connect.js';
import { handleCoreEvent, renewPasswords } from './mailboxes.js';
import { migrationsFolder } from './migrations.js';
import { mailRoutes } from './routes.js';
import { deleteOldSends } from './sending.js';

const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const { version } = JSON.parse(manifest) as { version: string };

await runService({
  name: 'mail',
  version,
  database: { migrationsFolder, migrateCommand: 'roomtree-mail-migrate' },
  variables: mailVariables,
  connect: (config) => connect(config),
  routes: mailRoutes,
  onEvent: handleCoreEvent,
  task: {
    intervalMs: 60 * 60 * 1000,
    run: async (db, { secrets }) => {
      await deleteOldSends(db);
      await renewPasswords(db, secrets);
    },
  },
});
