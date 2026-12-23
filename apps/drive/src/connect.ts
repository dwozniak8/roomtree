import type { Config } from '@roomtree/service-kit';
import type { DriveConfig } from './config.js';
import { createLinks, type Links } from './links.js';
import { createStorage, type Storage } from './storage.js';

/** What drive needs besides its databases. */
export interface Connected {
  storage: Storage;
  links: Links;
  maxFileBytes: number;
  /** Null without a limit. */
  maxSpaceBytes: number | null;
}

export async function connect(config: Config<DriveConfig>): Promise<Connected> {
  const { storage: settings, maxFileBytes, maxSpaceBytes } = config.own;
  const storage = createStorage(settings);
  await storage.prepare();
  const links = createLinks(config.publicUrl, settings.secretAccessKey);
  return { storage, links, maxFileBytes, maxSpaceBytes };
}
