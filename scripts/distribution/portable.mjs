// SPDX-License-Identifier: MIT

import { chmod, copyFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { distributionDigest, platformName, verifiedPlatform } from '../../src/distribution/installed.js';
import { installedHealth, makeDefaultConfig } from '../../src/distribution/health.js';
import { copyPayload, describePayload, listPayloadFiles, makeSnapshot, portableNode, verifyPayload, verifySnapshot }
  from '../../src/distribution/payload.js';
import { systemTar } from './ci-common.mjs';
import { npm, readJSON, run, writeJSON } from './package-tools.mjs';

async function temporary(work) {
  const dir = await mkdtemp(join(tmpdir(), 'jinka-qualification-'));
  try { return await work(dir); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
}

async function qualification(product, node, expected) {
  return temporary(async dir => {
    const config = join(dir, 'config.json');
    await makeDefaultConfig(product, config);
    const result = await installedHealth({ node, product, config });
    if (result.Version !== expected.Version || result.SourceSHA !== expected.SourceSHA)
      throw new Error('Qualification resolved the wrong installed version');
    return result;
  });
}

export async function verifyGlobal(prefix, name, Version, SourceSHA, out) {
  const directory = process.platform === 'win32' ? ['node_modules'] : ['lib', 'node_modules'];
  const product = join(prefix, ...directory, ...name.split('/'));
  const { release } = verifiedPlatform(product);
  const command = release.Command + (process.platform === 'win32' ? '.cmd' : '');
  const shims = process.platform === 'win32' ? prefix : join(prefix, 'bin');
  if (!(await stat(join(shims, command))).isFile()) throw new Error('Global npm CLI shim was not installed');
  const result = await qualification(product, process.execPath, { Version, SourceSHA });
  if (out) writeJSON(resolve(out), result);
  return result;
}

const shellLauncher = `#!/bin/sh
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$base/node/node" "$base/launch.js" "$@"
`;
const windowsLauncher = `@echo off\r\n"%~dp0node\\node.exe" "%~dp0launch.js" %*\r\nexit /b %errorlevel%\r\n`;

export async function buildPortable({ identity, out, stage, packageDir, nodeRoot, sourceArchive, registry }) {
  const packages = readJSON(join(packageDir, 'package-set.json'));
  const platform = platformName();
  const descriptor = packages.Platforms?.find(item => item.Platform === platform);
  if (packages.Version !== identity.Version || packages.SourceSHA !== identity.SourceSHA ||
      packages.PackageName !== identity.PackageName || !descriptor) throw new Error('Wrong package set for portable archive');
  const tarball = join(packageDir, packages.Root.Filename);
  if (basename(packages.Root.Filename) !== packages.Root.Filename ||
      distributionDigest(tarball) !== packages.Root.SHA256) throw new Error('Root npm artifact digest mismatch');
  const app = join(stage, 'app');
  await mkdir(app);
  writeJSON(join(app, 'package.json'), { name: 'jinka-portable-installation', private: true, type: 'module' });
  const npmConfig = join(app, '.npmrc');
  const scope = identity.PackageName.split('/')[0];
  await writeFile(npmConfig, `${scope}:registry=${registry}\n`, { flag: 'wx', mode: 0o600 });
  try {
    npm(['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--no-bin-links',
      '--registry', 'https://registry.npmjs.org/', tarball], { cwd: app });
  } finally { await rm(npmConfig, { force: true }); }
  await Promise.all(['package-lock.json', 'node_modules/.package-lock.json'].map(file => rm(join(app, file), { force: true })));
  await writeFile(join(app, 'package.json'),
    JSON.stringify({ name: 'jinka-portable-installation', private: true, type: 'module' }) + '\n');
  const product = join(app, 'node_modules', ...identity.PackageName.split('/'));
  const { release, assetRoot } = verifiedPlatform(product);
  if (distributionDigest(join(assetRoot, 'platform.json')) !== descriptor.ManifestSHA256 ||
      release.CoreSHA256 !== packages.CoreSHA256) throw new Error('Portable installation changed core or platform identity');
  await mkdir(join(stage, 'node'));
  const officialNode = join(nodeRoot, ...(platform === 'win32-x64' ? ['node.exe'] : ['bin', 'node']));
  const node = portableNode(stage);
  await copyFile(officialNode, node);
  if (process.platform !== 'win32') await chmod(node, 0o755);
  if (!/^v24\./.test(run(node, ['--version']))) throw new Error('Unsupported portable Node version');
  const license = join(nodeRoot, 'LICENSE');
  await copyFile(license, join(stage, 'node', 'LICENSE'));
  await mkdir(join(stage, 'source'));
  await copyFile(sourceArchive, join(stage, 'source', basename(sourceArchive)));
  const relativeProduct = './app/node_modules/' + identity.PackageName + '/bin/jinka-distribution.js';
  await writeFile(join(stage, 'launch.js'), "// SPDX-License-Identifier: MIT\nconst {dispatch} = await import(" +
    JSON.stringify(relativeProduct) + ");\nawait dispatch('jinka');\n", { flag: 'wx' });
  writeJSON(join(stage, 'package.json'), { private: true, type: 'module' });
  const launcher = identity.Command + (platform === 'win32-x64' ? '.cmd' : '');
  await writeFile(join(stage, launcher), platform === 'win32-x64' ? windowsLauncher : shellLauncher,
    { flag: 'wx', mode: 0o755 });
  const payload = { Schema: 1, Platform: platform, PackageName: identity.PackageName, Version: identity.Version,
    SourceSHA: identity.SourceSHA, CoreSHA256: release.CoreSHA256, RootIntegrity: packages.Root.Integrity,
    Files: await describePayload(stage) };
  writeJSON(join(stage, 'portable.json'), payload);
  const smoke = await qualification(product, node, identity);
  const filename = identity.Command + '-' + identity.Version + '-' + platform + '.portable.tar.gz';
  const archive = join(out, filename);
  const tick = new Date('2000-01-01T00:00:00.000Z');
  const paths = await listPayloadFiles(stage);
  for (const path of paths) await utimes(join(stage, path), tick, tick);
  await temporary(async tmp => {
    const listing = join(tmp, 'members.txt');
    await writeFile(listing, paths.join('\n') + '\n');
    const tempArchive = join(tmp, filename);
    run(systemTar, ['--format=ustar', '-czf', tempArchive, '-C', stage, '-T', listing]);
    await copyFile(tempArchive, archive, constants.COPYFILE_EXCL);
  });
  const receipt = { Schema: 1, Filename: filename, Platform: platform, PackageName: identity.PackageName,
    Version: identity.Version, SourceSHA: identity.SourceSHA, CoreSHA256: release.CoreSHA256,
    ArtifactSHA256: distributionDigest(archive), PayloadManifestSHA256: distributionDigest(join(stage, 'portable.json')),
    RootIntegrity: packages.Root.Integrity, Bytes: (await stat(archive)).size, Controller: smoke.Controller };
  writeJSON(archive + '.json', receipt);
  return receipt;
}

export async function verifyPortable(directory, out) {
  const { manifest, digest, product, node } = await verifyPayload(directory);
  const result = await temporary(async work => {
    const original = join(work, 'original');
    const state = join(original, 'state');
    await mkdir(state, { recursive: true, mode: 0o700 });
    await makeDefaultConfig(product, join(original, 'config.json'));
    await writeFile(join(state, 'registry.fixture.json'), '{"GoalID":"fixture","CurrentStatus":"COMPLETED"}\n', { flag: 'wx' });
    await writeFile(join(state, 'ledger.fixture.jsonl'), '{"ExecutionID":"fixture","State":"UNKNOWN"}\n', { flag: 'wx' });
    const before = await describePayload(original);
    const snapshot = join(work, 'snapshot');
    const snapshotHash = await makeSnapshot(original, snapshot);
    await verifySnapshot(snapshot, snapshotHash);
    const restored = join(work, 'restored');
    await copyPayload(snapshot, restored);
    await rm(join(restored, 'snapshot.json'));
    if (JSON.stringify(before) !== JSON.stringify(await describePayload(restored)))
      throw new Error('Restored Registry or Ledger bytes changed');
    const health = await installedHealth({ node, product, config: join(restored, 'config.json') });
    return { ...health, PayloadManifestSHA256: digest, RootIntegrity: manifest.RootIntegrity,
      OfflineRestore: 'PASS', SnapshotSHA256: snapshotHash, RestoredConfigSHA256: before['config.json'],
      RestoredRegistrySHA256: before['state/registry.fixture.json'], RestoredLedgerSHA256: before['state/ledger.fixture.jsonl'] };
  });
  if (out) writeJSON(resolve(out), result);
  return result;
}
