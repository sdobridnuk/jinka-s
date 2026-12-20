// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const distributionRoot = fileURLToPath(new URL('../../', import.meta.url));
export const distributionNodeRange = '>=24 <25';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const distributionDigest = value => sha256(readFileSync(value));
export const supportedPlatforms = Object.freeze(['linux-x64', 'win32-x64']);
export const requiredPlatformFiles = Object.freeze({
  'win32-x64': Object.freeze(['runtime/bin/JinkaJobHost.exe', 'runtime/bin/JinkaJobHost.exe.build.json']),
  'linux-x64': Object.freeze(['deploy/linux/install-service.sh', 'deploy/systemd/jinka-controller.service'])
});

export const platformName = (platform = process.platform, arch = process.arch) => {
  const key = platform + '-' + arch;
  if (!supportedPlatforms.includes(key)) throw new Error('Unsupported Jinka platform: ' + key);
  return key;
};

export function distributionInfo(root = distributionRoot) {
  let release;
  try { release = JSON.parse(readFileSync(join(root, 'jinka-distribution.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (release.Schema !== 1 || release.PackageName !== name || release.Version !== version ||
      !/^[0-9a-f]{40,64}$/.test(release.SourceSHA ?? '') ||
      !/^[0-9a-f]{40,64}$/.test(release.SourceTree ?? '') ||
      !/^[0-9a-f]{64}$/.test(release.CoreSHA256 ?? '') ||
      release.NodeRange !== distributionNodeRange) throw new Error('Jinka distribution identity is invalid');
  return release;
}

export function validateListedFiles(root, files) {
  if (!files || !Object.keys(files).length) throw new Error('Distribution file manifest is empty');
  for (const [file, digest] of Object.entries(files)) {
    if (/[\\:\x00-\x1f]/.test(file) || file.split('/').some(part => !part || part === '.' || part === '..') ||
        !/^[0-9a-f]{64}$/.test(digest))
      throw new Error('Invalid distribution asset path: ' + file);
    const path = resolve(root, file);
    if (!lstatSync(path).isFile() || distributionDigest(path) !== digest)
      throw new Error('Jinka distribution integrity mismatch: ' + file);
  }
}

export function verifiedPlatform(root = distributionRoot) {
  const platform = platformName();
  const release = distributionInfo(root);
  if (!release) throw new Error('Jinka distribution manifest is missing');
  if (Number(process.versions.node.split('.')[0]) !== 24)
    throw new Error('Jinka requires Node.js ' + distributionNodeRange);
  const expected = release.Platforms?.[platform];
  if (!expected || expected.Name !== release.PackageName + '-' + platform)
    throw new Error('Jinka manifest lacks platform ' + platform);
  const require = createRequire(join(root, 'package.json'));
  let assetRoot;
  try { assetRoot = resolve(require.resolve(expected.Name + '/package.json'), '..'); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND')
      throw new Error('Missing Jinka platform package ' + expected.Name + '@' + release.Version, { cause: error });
    throw error;
  }
  const meta = JSON.parse(readFileSync(join(assetRoot, 'package.json'), 'utf8'));
  const manifestPath = join(assetRoot, 'platform.json');
  if (meta.name !== expected.Name || meta.version !== release.Version ||
      distributionDigest(manifestPath) !== expected.ManifestSHA256)
    throw new Error('Jinka platform package identity mismatch: ' + expected.Name);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.Platform !== platform || manifest.Version !== release.Version ||
      manifest.SourceSHA !== release.SourceSHA || !manifest.Files ||
      requiredPlatformFiles[platform].some(file => !Object.hasOwn(manifest.Files, file)))
    throw new Error('Jinka platform manifest is incompatible');
  validateListedFiles(assetRoot, manifest.Files);
  return { release, platform, assetRoot, manifest };
}
