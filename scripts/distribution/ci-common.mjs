// SPDX-License-Identifier: MIT
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const platforms = ['linux-x64', 'win32-x64'];
export const releaseVersion = /^(?:[4-9]|[1-9]\d+)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/u;
export const commitSHA = /^[a-f0-9]{40}$/u;
export const fileSHA = /^[a-f0-9]{64}$/u;
// Git Bash can prepend GNU tar, which treats a native drive letter as a remote host.
export const systemTar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
export const readJSON = async path => JSON.parse(await readFile(path, 'utf8'));
export const writeJSON = (path, document) => writeFile(path, JSON.stringify(document, null, 2) + '\n');

export async function fileDigest(path, algorithm = 'sha256', encoding = 'hex') {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

export function editionStem(edition) {
  if (edition === 'private') return 'jinka';
  if (edition === 'public') return 'jinka-s';
  throw Error('Unsupported distribution edition');
}

export function packageNames(edition, version) {
  if (!releaseVersion.test(version)) throw Error('Expected an immutable Jinka V4 SemVer');
  const stem = editionStem(edition);
  return [...platforms.map(platform => stem + '-' + platform), stem].map(name => ({
    name: '@sdobridnuk/' + name,
    file: 'sdobridnuk-' + name + '-' + version + '.tgz'
  }));
}

export function npmCLI(node = process.execPath) {
  const parent = dirname(node);
  return process.platform === 'win32'
    ? join(parent, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : resolve(parent, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

export function processRun(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options });
    const output = [], errors = [];
    let bytes = 0;
    const collect = list => chunk => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) child.kill();
      else list.push(chunk);
    };
    child.stdout.on('data', collect(output));
    child.stderr.on('data', collect(errors));
    child.once('error', reject);
    child.once('close', (code, signal) => resolvePromise({
      code, signal, stdout: Buffer.concat(output).toString('utf8'), stderr: Buffer.concat(errors).toString('utf8')
    }));
  });
}

export async function checkedRun(command, args, options) {
  const result = await processRun(command, args, options);
  if (result.code !== 0) throw Error(`${command} ${args[0]} failed (${result.code ?? result.signal}): ${result.stderr}`);
  return result.stdout.trim();
}

export function readPackMetadata(file) {
  return JSON.parse(execFileSync(systemTar,
    ['-xOf', file, 'package/package.json'], { encoding: 'utf8', maxBuffer: 1024 * 1024 }));
}
