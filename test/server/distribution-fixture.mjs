// SPDX-License-Identifier: MIT

import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { distributionDigest, distributionNodeRange, platformName, requiredPlatformFiles } from '../../src/distribution/installed.js';
import { describePayload, portableNode } from '../../src/distribution/payload.js';

const packageName = '@sdobridnuk/jinka-s';
export const productPath = path => join(path, 'app', 'node_modules', ...packageName.split('/'));
const json = (file, value) => writeFile(file, JSON.stringify(value));

export async function releaseFixture(directory, version, source) {
  const product = productPath(directory);
  const platform = platformName();
  const platformPackageName = packageName + '-' + platform;
  const assets = join(product, 'node_modules', ...platformPackageName.split('/'));
  await Promise.all(['src', 'bin', 'config'].map(path => mkdir(join(product, path), { recursive: true })));
  await mkdir(join(directory, 'node'));
  await copyFile(process.execPath, portableNode(directory));
  await mkdir(assets, { recursive: true });
  const platformFiles = {};
  for (const file of requiredPlatformFiles[platform]) {
    const target = join(assets, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, 'fixture');
    platformFiles[file] = distributionDigest(target);
  }
  await json(join(assets, 'package.json'), { name: platformPackageName, version });
  await json(join(assets, 'platform.json'), {
    Name: platformPackageName, Version: version, Platform: platform, SourceSHA: source, Files: platformFiles
  });
  await json(join(product, 'package.json'), { name: packageName, version, type: 'module' });
  const settings = { controller: { metadata: 'state/controller.json' }, runtime: { pid: 'state/jinka.pid' } };
  await json(join(product, 'config', 'jinka.portable.example.json'), settings);
  await writeFile(join(product, 'src', 'jinka-config.js'),
    "export async function loadJinkaConfig(file) { return JSON.parse(await (await import('node:fs/promises')).readFile(file)); }");
  await writeFile(join(product, 'bin', 'jinka.js'), `
    import { readFile, writeFile } from 'node:fs/promises';
    import { setTimeout as delay } from 'node:timers/promises';
    const [mode, marker, gate, result] = process.argv.slice(2);
    if (mode === 'run-fixture') {
      await writeFile(marker, '${version}');
      while (await readFile(gate, 'utf8').then(() => false, () => true)) await delay(50);
      await writeFile(result, '${version}');
    }
  `);
  const identity = { Schema: 1, PackageName: packageName, Version: version,
    Platform: platform, SourceSHA: source, SourceTree: 'f'.repeat(40), CoreSHA256: 'c'.repeat(64),
    NodeRange: distributionNodeRange };
  const files = await describePayload(product, file => !file.startsWith('node_modules/'));
  await json(join(product, 'jinka-distribution.json'), { ...identity, Files: files, Platforms: {
    [platform]: { Name: platformPackageName, ManifestSHA256: distributionDigest(join(assets, 'platform.json')) }
  } });
  await json(join(directory, 'portable.json'), { ...identity, Files: await describePayload(directory) });
  return { product, digest: distributionDigest(join(directory, 'portable.json')), assets };
}
