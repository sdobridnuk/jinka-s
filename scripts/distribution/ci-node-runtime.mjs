// SPDX-License-Identifier: MIT
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checkedRun, fileDigest, systemTar } from './ci-common.mjs';

const version = '24.19.0';
const archives = {
  win32: ['win-x64.zip', '57f71ab3652e797d84acddc79c81cc9ff1c6ddb2a1974cdb83f00fee9bff4c73'],
  linux: ['linux-x64.tar.gz', 'f625d97cd707df4ff96254916fbc5ff014f09c09effe5a1e0ca8f6d41a8789d4']
};
const [suffix, expected] = archives[process.platform] ?? [];
if (!suffix || process.arch !== 'x64' || process.argv.length !== 3) {
  throw Error('Expected a new portable Node directory on a supported x64 platform');
}
const destination = resolve(process.argv[2]);
await mkdir(dirname(destination), { recursive: true });
const stage = await mkdtemp(join(dirname(destination), '.node-runtime-'));
try {
  const filename = 'node-v' + version + '-' + suffix;
  const archive = join(stage, filename);
  const response = await fetch('https://nodejs.org/dist/v' + version + '/' + filename,
    { signal: AbortSignal.timeout(180000), redirect: 'error' });
  if (!response.ok || !response.body) throw Error('Could not download the pinned Node runtime');
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archive, { flags: 'wx' }));
  if (await fileDigest(archive) !== expected) throw Error('Node distribution SHA-256 mismatch');
  await checkedRun(systemTar, ['-xf', archive, '-C', stage]);
  const directory = join(stage, filename.replace(/\.(?:zip|tar\.gz)$/u, ''));
  const executable = join(directory, process.platform === 'win32' ? 'node.exe' : 'bin/node');
  if (await checkedRun(executable, ['--version']) !== 'v' + version) throw Error('Wrong portable Node runtime');
  await rename(directory, destination);
  console.log(destination);
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 3 });
}
