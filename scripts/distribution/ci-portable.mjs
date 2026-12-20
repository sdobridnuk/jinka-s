// SPDX-License-Identifier: MIT
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkedRun } from './ci-common.mjs';
import { qualificationRegistry } from './qualification-registry.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pack = join(here, 'pack.mjs');
const names = ['edition', 'version', 'tag', 'source-sha', 'source-tree', 'out', 'package-dir', 'node-root', 'source-archive'];
const { values } = parseArgs({ options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) });
const options = names.flatMap(name => {
  if (!values[name]) throw Error('Missing --' + name);
  return ['--' + name, values[name]];
});
const registry = await qualificationRegistry(resolve(values['package-dir']), values.edition, values.version);
try {
  console.log(await checkedRun(process.execPath, [pack, 'portable', ...options, '--registry', registry.url]));
} finally { await registry.close(); }
