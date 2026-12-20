// SPDX-License-Identifier: MIT

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { distributionDigest, sha256 } from '../../src/distribution/installed.js';

export const readJSON = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
export const writeJSON = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
export const temporaryDirectory = (parent, name) => {
  const path = join(parent, '.' + name + '-' + randomUUID());
  mkdirSync(path, { recursive: false, mode: 0o700 });
  return path;
};

export const run = (binary, args, settings = {}) => execFileSync(binary, args, {
  encoding: 'utf8', windowsHide: true, timeout: 240000, ...settings
}).trim();

export const npm = (args, settings = {}) => {
  const bundled = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const cli = process.env.npm_execpath || (existsSync(bundled) ? bundled : null);
  const common = { ...settings, env: { ...process.env, npm_config_update_notifier: 'false', ...settings.env } };
  if (cli) return run(process.execPath, [cli, ...args], common);
  if (process.platform !== 'win32') return run('npm', args, common);
  throw new Error('npm-cli.js was not found next to the official Windows Node executable');
};

export const copy = (root, stage, path) => {
  const from = join(root, path);
  const to = join(stage, path);
  const info = lstatSync(from);
  mkdirSync(dirname(to), { recursive: true });
  if (info.isFile()) copyFileSync(from, to);
  else if (info.isDirectory()) cpSync(from, to, { recursive: true, filter: source => {
    const stat = lstatSync(source);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error('Unexpected non-regular file in product source: ' + source);
    return !['.git', 'node_modules', '__pycache__'].includes(source.split(sep).at(-1));
  } });
  else throw new Error('Unexpected non-regular file in product source: ' + path);
};

export const listFiles = (path, root = path) => readdirSync(path, { withFileTypes: true })
  .flatMap(item => {
    const itemPath = join(path, item.name);
    if (item.isDirectory()) return listFiles(itemPath, root);
    if (!item.isFile()) throw new Error('Unexpected non-regular file: ' + itemPath);
    return [relative(root, itemPath).split(sep).join('/')];
  }).sort();

export const fileManifest = (root, files = listFiles(root)) =>
  Object.fromEntries(files.map(path => [path, distributionDigest(join(root, path))]));

export const manifestDigest = (files, select) => sha256(JSON.stringify(
  Object.entries(files).filter(([path]) => select(path)).sort(([first], [second]) =>
    first === second ? 0 : first < second ? -1 : 1)));

export const artifact = (out, manifest) => {
  const stage = temporaryDirectory(out, 'tarball');
  try {
    const [pack] = JSON.parse(npm(['pack', resolve(manifest), '--ignore-scripts', '--offline', '--json', '--pack-destination', stage]));
    const local = join(stage, pack.filename);
    const target = join(out, pack.filename);
    const SHA256 = distributionDigest(local);
    try { copyFileSync(local, target, constants.COPYFILE_EXCL); }
    catch (error) {
      if (error.code !== 'EEXIST' || SHA256 !== distributionDigest(target)) throw error;
    }
    return { Filename: pack.filename, Name: pack.name, Version: pack.version,
      SHA256, Integrity: pack.integrity, Bytes: pack.size };
  } finally { rmSync(stage, { recursive: true, force: true }); }
};

export function registryURL(value) {
  const parsed = new URL(value);
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
      parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'))
    throw new Error('Use an HTTPS registry or the local qualification registry, with credentials configured outside the URL');
  return parsed.href;
}
