// SPDX-License-Identifier: MIT

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { verifiedPlatform } from '../src/distribution/installed.js';
import { releaseManager, withDownloadedRelease } from '../src/distribution/manager.js';

const releaseUsage = [
  'release status',
  'release health',
  'release update --from DIRECTORY --digest SHA256',
  'release update --url HTTPS_URL --archive-sha256 SHA256 --digest SHA256',
  'release activate --digest SHA256 --revision REVISION --approval FILE',
  '  Trusted approval digest: JINKA_RELEASE_APPROVAL_SHA256',
  'release backup --out NEW_DIRECTORY',
  'release restore --from DIRECTORY --digest SHA256'
].join('\n');

async function releaseCommand(input) {
  const [action, ...args] = input;
  if (!action || action === 'help' || action === '--help') return releaseUsage;
  const commands = { status: [], health: [], update: ['from', 'digest', 'url', 'archive-sha256'],
    activate: ['digest', 'revision', 'approval'],
    backup: ['out'], restore: ['from', 'digest'] };
  if (!Object.hasOwn(commands, action)) throw new Error('Unknown release command\n' + releaseUsage);
  const { values } = parseArgs({ args, options: Object.fromEntries(commands[action].map(key => [key, { type: 'string' }])) });
  if (action !== 'update' && commands[action].some(key => !values[key])) throw new Error('Missing option\n' + releaseUsage);
  const manager = releaseManager();
  switch (action) {
    case 'status': return manager.status();
    case 'health': return manager.health();
    case 'update': {
      const { from, url, digest, 'archive-sha256': artifactDigest } = values;
      if (from && !url && !artifactDigest && digest) return manager.update(resolve(from), digest);
      if (url && !from && artifactDigest && digest)
        return withDownloadedRelease({ url, artifactDigest, manifestDigest: digest }, manager.update);
      throw new Error('Specify exactly one candidate source and its required digests\n' + releaseUsage);
    }
    case 'activate':
      if (!/^(?:0|[1-9]\d*)$/.test(values.revision)) throw new Error('Invalid expected revision');
      return manager.activate(values.digest, Number(values.revision), resolve(values.approval));
    case 'backup': return manager.backup(resolve(values.out));
    case 'restore': return manager.restore(resolve(values.from), values.digest);
  }
}

export async function dispatch(entry, args = process.argv.slice(2)) {
  try {
    verifiedPlatform();
    if (entry === 'jinka' && args[0] === 'release') {
      const result = await releaseCommand(args.slice(1));
      console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    } else {
      process.exitCode = await releaseManager().launch(entry, args);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === '--preflight') {
    try { verifiedPlatform(); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  } else await dispatch('jinka');
}
