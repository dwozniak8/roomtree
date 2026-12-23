import { asc, eq, sql } from 'drizzle-orm';
import type { Db } from './db.js';
import { CoreError } from './errors.js';
import { now, services } from './schema.js';

export const HEARTBEAT_INTERVAL_MS = 20_000;
export const UNAVAILABLE_AFTER_SECONDS = 60;

export interface ServiceRegistration {
  name: string;
  publicUrl: string;
  version: string;
}

export interface ServiceStatus extends ServiceRegistration {
  state: 'available' | 'unavailable';
}

export async function heartbeat(db: Db, service: ServiceRegistration): Promise<void> {
  const { name, publicUrl, version } = service;
  const values = { publicUrl, version, lastSeenAt: now };
  await db
    .insert(services)
    .values({ name, ...values })
    .onConflictDoUpdate({ target: services.name, set: values });
}

export async function listServices(db: Db): Promise<ServiceStatus[]> {
  return db
    .select({
      name: services.name,
      publicUrl: services.publicUrl,
      version: services.version,
      state: sql<ServiceStatus['state']>`case
        when ${services.lastSeenAt} > ${now} - make_interval(secs => ${UNAVAILABLE_AFTER_SECONDS})
        then 'available' else 'unavailable' end`,
    })
    .from(services)
    .orderBy(asc(services.name));
}

export async function removeService(db: Db, name: string): Promise<void> {
  const { rowCount } = await db.delete(services).where(eq(services.name, name));
  if (!rowCount) throw new CoreError('service_not_found');
}
