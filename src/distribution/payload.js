// SPDX-License-Identifier: MIT

import { copyFile, cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { distributionDigest, platformName, validateListedFiles, verifiedPlatform } from './installed.js';

export async function listPayloadFiles(path, root = path) {
  const found = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) found.push(...await listPayloadFiles(file, root));
    else if (entry.isFile()) found.push(relative(root, file).split(sep).join('/'));
    else throw new Error('Unsupported file type in payload: ' + file);
  }
  return found.sort();
}

export async function describePayload(root, filter = () => true) {
  return Object.fromEntries((await listPayloadFiles(root)).filter(filter)
    .map(file => [file, distributionDigest(join(root, file))]));
}

export async function copyPayload(root, destination) {
  if (!(await lstat(root)).isDirectory()) throw new Error('Payload root must be a regular directory');
  await cp(root, destination, { recursive: true, errorOnExist: true, force: false,
    filter: async source => {
      const stat = await lstat(source);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('Unexpected non-regular payload file: ' + source);
      return true;
    } });
}

export function portableNode(root) {
  return join(root, 'node', process.platform === 'win32' ? 'node.exe' : 'node');
}

export async function verifyPayload(root, expectedDigest) {
  const manifestPath = join(root, 'portable.json');
  const digest = distributionDigest(manifestPath);
  if (expectedDigest !== undefined && expectedDigest !== digest) throw new Error('Portable manifest digest mismatch');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.Schema !== 1 || manifest.Platform !== platformName() ||
      !/^@sdobridnuk\/jinka(?:-s)?$/.test(manifest.PackageName ?? '') ||
      !/^[a-f0-9]{64}$/.test(manifest.CoreSHA256 ?? '')) throw new Error('Invalid portable distribution manifest');
  const names = (await listPayloadFiles(root)).filter(path => path !== 'portable.json');
  if (names.length !== Object.keys(manifest.Files ?? {}).length ||
      names.some(path => !Object.hasOwn(manifest.Files, path))) throw new Error('Portable artifact file set mismatch');
  validateListedFiles(root, manifest.Files);
  const product = join(root, 'app', 'node_modules', ...manifest.PackageName.split('/'));
  const { release } = verifiedPlatform(product);
  if (manifest.Version !== release.Version || manifest.SourceSHA !== release.SourceSHA ||
      manifest.CoreSHA256 !== release.CoreSHA256) throw new Error('Portable npm release identity mismatch');
  return { manifest, digest, product, node: portableNode(root) };
}

export async function makeSnapshot(shared, destination) {
  const root = resolve(destination);
  await mkdir(root, { mode: 0o700 });
  const source = resolve(shared);
  await copyFile(join(source, 'config.json'), join(root, 'config.json'));
  await copyPayload(join(source, 'state'), join(root, 'state'));
  const snapshot = { Schema: 1, Files: await describePayload(root) };
  await writeFile(join(root, 'snapshot.json'), JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return distributionDigest(join(root, 'snapshot.json'));
}

export async function verifySnapshot(root, expectedDigest) {
  const path = join(root, 'snapshot.json');
  if (distributionDigest(path) !== expectedDigest) throw new Error('Snapshot manifest digest mismatch');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  const paths = (await listPayloadFiles(root)).filter(file => file !== 'snapshot.json');
  if (manifest.Schema !== 1 || paths.length !== Object.keys(manifest.Files ?? {}).length ||
      paths.some(file => !Object.hasOwn(manifest.Files, file) || file !== 'config.json' && !file.startsWith('state/')))
    throw new Error('Snapshot file set mismatch');
  validateListedFiles(root, manifest.Files);
  return manifest;
}
