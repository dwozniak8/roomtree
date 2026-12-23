import { readFileSync } from 'node:fs';
import { runService } from '@roomtree/service-kit';
import { directoryRoutes } from './routes.js';

const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const { version } = JSON.parse(manifest) as { version: string };

await runService({ name: 'dashboard', version, routes: directoryRoutes });
