// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { distributionInfo } from './distribution/installed.js';

const root = new URL('../', import.meta.url);
const read = (file) => JSON.parse(readFileSync(new URL(file, root), 'utf8'));
const { version, name } = read('package.json');
export const BUILD_IDENTITY_SCHEMA = 1;
export const BUILD_TOOL_VERSION = 'jinka-pack-v1';
export const validateBuildIdentity = (data) => {
  if (data.BuildIdentitySchema !== BUILD_IDENTITY_SCHEMA || !Number.isSafeInteger(data.BuildNumber) || data.BuildNumber < 1 ||
    !/^[a-f0-9]{40,64}$/.test(data.SourceCommitSha) || !/^[a-f0-9]{40,64}$/.test(data.SourceTreeSha) ||
    !/^[a-f0-9-]{36}$/.test(data.RegistryID) || !['DEV', 'RC', 'STABLE'].includes(data.BuildChannel) || !data.BuildToolVersion ||
    !data.ProductVersion || !data.PackageName || !data.Platform || !Number.isFinite(Date.parse(data.BuildTimestampUtc))) {
    throw new Error('JINKA_BUILD_MANIFEST_INVALID');
  }
  return data;
};

function sourceCommit() {
  if (!existsSync(new URL('.git', root))) return null;
  try {
    const sha = execFileSync('git', ['--git-dir=.git', 'rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: fileURLToPath(root), encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return /^[a-f0-9]{40,64}$/.test(sha) ? sha : null;
  } catch { return null; }
}

const embedded = () => {
  try {
    const data = validateBuildIdentity(read('jinka-build.json'));
    if (data.ProductVersion !== version || data.PackageName !== name) throw new Error('JINKA_BUILD_PACKAGE_MISMATCH');
    return data;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const release = distributionInfo();
    if (release) return { ProductVersion: version, PackageName: name, BuildNumber: null,
      SourceCommitSha: release.SourceSHA, SourceTreeSha: release.SourceTree, CoreSHA256: release.CoreSHA256,
      GitTag: release.GitTag, BuildChannel: 'CANDIDATE', BuildIdentitySchema: BUILD_IDENTITY_SCHEMA };
    return { ProductVersion: version, PackageName: name, BuildNumber: null, SourceCommitSha: sourceCommit(),
      BuildChannel: 'SOURCE', BuildIdentitySchema: BUILD_IDENTITY_SCHEMA };
  }
};
export const buildIdentity = Object.freeze({ ...embedded(), PackageRoot: fileURLToPath(root),
  NodeExecutable: process.execPath, EntryPoint: process.argv[1] ?? null });
export const buildLabel = (data = buildIdentity) => {
  const prefix = 'JINKA v' + data.ProductVersion;
  const commit = data.SourceCommitSha?.slice(0, 7);
  if (data.BuildChannel === 'CANDIDATE') return prefix + ' | ' + commit + ' | CANDIDATE';
  if (data.BuildChannel === 'SOURCE') return prefix + ' | SOURCE' + (commit ? ' · commit ' + commit : '');
  return prefix + ' | build ' + String(data.BuildNumber).padStart(4, '0') + ' | ' + commit + ' | ' + data.BuildChannel;
};
export const buildMismatch = (local, remote) => Boolean(remote && ['ProductVersion', 'BuildNumber', 'SourceCommitSha',
  'SourceTreeSha', 'CoreSHA256', 'RegistryID', 'BuildChannel', 'Platform'].some((key) => local[key] !== remote[key]));
