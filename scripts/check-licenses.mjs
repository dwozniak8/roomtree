// Fails when a dependency that we ship has a license we have not accepted.
// Usage: pnpm licenses list --prod --json | node scripts/check-licenses.mjs
import { readFileSync } from 'node:fs';

// Compatible with Apache 2.0. Ask in the pull request before adding one.
// A license is compared as one string. An SPDX expression such as `(MIT OR Apache-2.0)`
// is not matched by its parts, so it needs its own entry.
const ACCEPTED = [
  // We take the MIT license of this package.
  '(MIT OR EUPL-1.1+)',
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MIT',
  'MIT-0',
  'Unlicense',
];

const licenses = JSON.parse(readFileSync(0, 'utf8'));
const refused = Object.entries(licenses).filter(([license]) => !ACCEPTED.includes(license));
for (const [license, packages] of refused) {
  console.error(`${license}: ${packages.map(({ name }) => name).join(', ')}`);
}
if (!Object.keys(licenses).length) throw new Error('The list of licenses is empty');
if (refused.length) process.exit(1);
console.log('All licenses are accepted');
