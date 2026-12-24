#!/usr/bin/env node
import { runMigrationCommand } from '@roomtree/core';
import { migrationsFolder } from './migrations.js';

await runMigrationCommand({ variable: 'DATABASE_URL', name: 'tasks', migrationsFolder });
