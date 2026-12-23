#!/usr/bin/env node
import { runMigrationCommand } from './migrate-command.js';

await runMigrationCommand({ variable: 'CORE_DATABASE_URL', name: 'core' });
