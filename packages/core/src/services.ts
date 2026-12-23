import type { Db } from './db.js';
import { CoreError } from './errors.js';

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
  await db.query(
    `insert into services (name, public_url, version, last_seen_at)
     values ($1, $2, $3, clock_timestamp())
     on conflict (name) do update set public_url = excluded.public_url,
       version = excluded.version, last_seen_at = excluded.last_seen_at`,
    [service.name, service.publicUrl, service.version],
  );
}

export async function listServices(db: Db): Promise<ServiceStatus[]> {
  const { rows } = await db.query<ServiceStatus>(
    `select name, public_url as "publicUrl", version,
       case when last_seen_at > clock_timestamp() - make_interval(secs => $1)
         then 'available' else 'unavailable' end as state
     from services order by name`,
    [UNAVAILABLE_AFTER_SECONDS],
  );
  return rows;
}

export async function removeService(db: Db, name: string): Promise<void> {
  const { rowCount } = await db.query('delete from services where name = $1', [name]);
  if (!rowCount) throw new CoreError('service_not_found');
}
