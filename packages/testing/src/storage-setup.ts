import { randomBytes } from 'node:crypto';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';

export interface TestStorage {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    /** Versity Gateway, the storage of the example. */
    storage: TestStorage;
    /** Garage, a second product, for the storage module only. */
    otherStorage: TestStorage;
  }
}

const GARAGE = `
metadata_dir = "/tmp/meta"
data_dir = "/tmp/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_secret = "${randomBytes(32).toString('hex')}"
[s3_api]
s3_region = "us-east-1"
api_bind_addr = "0.0.0.0:3900"
`;

export default async function setup(project: TestProject) {
  const accessKeyId = `GK${randomBytes(12).toString('hex')}`;
  const secretAccessKey = randomBytes(32).toString('hex');
  const [versity, garage] = await Promise.all([
    // The version of examples/compose.yaml.
    new GenericContainer('versity/versitygw:v1.12.0')
      .withEnvironment({ ROOT_ACCESS_KEY: accessKeyId, ROOT_SECRET_KEY: secretAccessKey })
      // Not in /tmp: the image keeps other directories there.
      .withCommand(['--quiet', '--health', '/health', 'posix', '/mnt'])
      .withExposedPorts(7070)
      .withWaitStrategy(Wait.forHttp('/health', 7070))
      .start(),
    new GenericContainer('dxflrs/garage:v2.6.0')
      .withEnvironment({
        GARAGE_DEFAULT_ACCESS_KEY: accessKeyId,
        GARAGE_DEFAULT_SECRET_KEY: secretAccessKey,
      })
      .withCopyContentToContainer([{ content: GARAGE, target: '/etc/garage.toml' }])
      .withCommand(['/garage', 'server', '--single-node', '--default-access-key'])
      .withExposedPorts(3900)
      .withWaitStrategy(Wait.forLogMessage(/S3 API server listening/))
      .start(),
  ]);
  const describe = (container: StartedTestContainer, port: number) => ({
    endpoint: `http://${container.getHost()}:${container.getMappedPort(port)}`,
    accessKeyId,
    secretAccessKey,
  });
  project.provide('storage', describe(versity, 7070));
  project.provide('otherStorage', describe(garage, 3900));
  return async () => {
    await Promise.all([versity.stop(), garage.stop()]);
  };
}
