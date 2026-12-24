// Assigns the mailboxes of the example. Your backend does this when it creates an account.
import { readFile } from 'node:fs/promises';

const MAIL = 'http://mail:3000/v1';

/** The mail server of the example has generated these. Keep yours in a secret store. */
async function readSecrets() {
  const lines = (await readFile('/credentials/backend', 'utf8')).trim().split('\n');
  return Object.fromEntries(lines.map((line) => line.split('=')));
}

/** Gives Ada a mailbox of her own, and the room General one that its members share. */
export async function assignMailboxes() {
  const secrets = await readSecrets();

  async function call(path, body) {
    const response = await fetch(MAIL + path, {
      headers: {
        'x-roomtree-key': secrets.SERVER_KEY,
        ...(body && { 'content-type': 'application/json' }),
      },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    const answer = await response.json();
    // It was assigned before.
    if (response.ok || answer.code === 'mailbox_address_taken') return answer;
    throw new Error(`Mail answered ${response.status} ${answer.code}`);
  }

  const [space] = (await call('/spaces?externalId=acme')).items;
  if (!space) return;
  const { items: rooms } = await call(`/rooms/${space.id}/children?limit=200`);
  const [general] = rooms
    .filter(({ metadata }) => metadata.example === 'General')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const assign = (name, owner, password) =>
    call('/mailboxes', {
      spaceId: space.id,
      ...owner,
      address: `${name.toLowerCase()}@example.test`,
      name,
      password,
    });
  await assign('Ada', { userId: 'Ada' }, secrets.ADA_PASSWORD);
  if (general) await assign('General', { roomId: general.id }, secrets.GENERAL_PASSWORD);
}
