// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { containsCredentialMarker, isCredentialPath } from './mission-project-memory.js';
import { requireDisk } from './disk-reserve.js';
import { missionWorktrees } from './mission-worktrees.js';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const maxBytes = 4 * 1024 * 1024;
const pathPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const allowedPath = path => typeof path === 'string' && path.length <= 180 && pathPattern.test(path) &&
  path.split('/').every(part => !part.endsWith('.') && !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));

const sourcePath = path => allowedPath(path) && !isCredentialPath(path) &&
  !/(?:^|\/)(?:secrets?(?:\.|$)|auth\.json$|[^/]*\.kdbx$)/i.test(path);
const protectedFile = /(?:^|\/)(?:AGENTS\.md|CODEOWNERS|CLAUDE\.md|GEMINI\.md)$/i;
const validWrites = (writes, paths) => Array.isArray(writes) && writes.length <= paths.length &&
  new Set(writes).size === writes.length && writes.every(path => paths.includes(path) && !protectedFile.test(path));
const safeContent = body => {
  if (body.includes(0) || containsCredentialMarker(body.toString('utf8'))) throw new Error('CODEX_WORKER_SOURCE_RESTRICTED');
};

const git = (cwd, args, options = {}) => exec('git', ['--literal-pathspecs', ...args], {
  cwd, timeout: 5000, windowsHide: true, maxBuffer: maxBytes, ...options,
  env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' }
});

function validateSelection(paths, writablePaths, createPaths, baseSHA) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 32 || !paths.every(sourcePath) || !validWrites(writablePaths, paths) ||
      !validWrites(createPaths, writablePaths) || createPaths.length === paths.length ||
      new Set(paths.map(path => path.toLowerCase())).size !== paths.length ||
      !/^[a-f0-9]{40}$/.test(baseSHA ?? '')) {
    throw new Error('CODEX_WORKER_SOURCE_SCOPE');
  }
}

// Compute the content-addressed slot name before creating the final Git worktree.
// No caller-controlled write destination is accepted by the preview.
export async function previewMissionWorkerSource({repository,missionID,taskID,baseSHA,paths,writablePaths=[],createPaths=[]}) {
  validateSelection(paths,writablePaths,createPaths,baseSHA);
  return materialize(await realpath(repository),missionID,taskID,baseSHA,paths,writablePaths,createPaths);
}

export async function stageMissionWorkerSource({ repository, worktreesDirectory, missionID, taskID, baseSHA,
  paths, writablePaths = [], createPaths = [], directory, journalDirectory }) {
  validateSelection(paths,writablePaths,createPaths,baseSHA);
  if (!isAbsolute(directory) || !isAbsolute(worktreesDirectory)) throw new Error('CODEX_WORKER_SOURCE_SCOPE');
  if (process.platform === 'linux') {
    const treeParent = await lstat(worktreesDirectory).then(() => worktreesDirectory, error => {
      if (error.code === 'ENOENT') return dirname(worktreesDirectory);
      throw error;
    });
    await requireDisk([repository, treeParent, dirname(directory)]);
  }
  const trees = missionWorktrees(repository, worktreesDirectory);
  const { path } = await trees.ensure(missionID, taskID, baseSHA, journalDirectory);
  const verify = async () => {
    if (await trees.head(path) !== baseSHA || await trees.status(path)) throw new Error('CODEX_WORKER_SOURCE_WORKTREE_DRIFT');
  };
  await verify();
  const canonical = await realpath(path);
  const parent = await realpath(dirname(directory));
  const stageRelative = relative(canonical, parent);
  if (!isAbsolute(stageRelative) && stageRelative !== '..' && !stageRelative.startsWith('..' + sep)) {
    throw new Error('CODEX_WORKER_SOURCE_STAGE_INSIDE_WORKTREE');
  }
  const result = await materialize(canonical,missionID,taskID,baseSHA,paths,writablePaths,createPaths,directory);
  await verify();
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(result.Manifest), { flag: 'wx', mode: 0o444 });
  await chmod(join(directory, 'manifest.json'), 0o444);
  if (process.platform === 'linux') await requireDisk([canonical, directory]);
  return { Worktree: canonical, ...result };
}

async function materialize(canonical,missionID,taskID,baseSHA,paths,writablePaths,createPaths,directory) {
  const sorted = [...paths].sort();
  const { stdout } = await git(canonical, ['ls-tree', '-r', '-z', baseSHA, '--', ...sorted]);
  const entries = stdout.split('\0').filter(Boolean).map(row => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.*)$/.exec(row);
    if (!match || !sorted.includes(match[3]) || createPaths.includes(match[3])) throw new Error('CODEX_WORKER_SOURCE_FILE_UNAPPROVED');
    return { Path: match[3], GitBlob: match[2], Executable: match[1] === '100755' };
  });
  for (const Path of createPaths) {
    // Predeclare empty files only inside an existing, canonical Git directory.
    const parts = Path.split('/');
    const leaf = parts.pop();
    const parent = parts.join('/');
    const tree = parent ? baseSHA + ':' + parent : baseSHA;
    const siblings = (await git(canonical, ['ls-tree', '-z', '--name-only', tree])).stdout.split('\0');
    if (siblings.some(name => name.toLowerCase() === leaf.toLowerCase())) throw new Error('CODEX_WORKER_SOURCE_EXISTS');
    entries.push({ Path, GitBlob: null, Executable: false, Create: true });
  }
  if (entries.length !== sorted.length) throw new Error('CODEX_WORKER_SOURCE_FILE_UNAPPROVED');
  const filesRoot = directory && join(directory, 'files');
  if (directory) {
    if (process.platform === 'linux') await requireDisk([canonical, dirname(directory)], BigInt(maxBytes));
    await mkdir(directory, { mode: 0o755 });
    await mkdir(filesRoot, { mode: 0o755 });
    await chmod(directory, 0o755);
    await chmod(filesRoot, 0o755);
  }
  let bytes = 0;
  const files = [];
  for (const entry of entries) {
    const size = entry.Create ? 0 : Number((await git(canonical, ['cat-file', '-s', entry.GitBlob])).stdout.trim());
    if (!Number.isSafeInteger(size) || size < 0 || bytes + size > maxBytes) throw new Error('CODEX_WORKER_SOURCE_SIZE');
    const { stdout: body } = entry.Create ? { stdout: Buffer.alloc(0) } : await git(canonical, ['cat-file', 'blob', entry.GitBlob], { encoding: 'buffer' });
    if (body.length !== size) throw new Error('CODEX_WORKER_SOURCE_SIZE');
    safeContent(body);
    bytes += size;
    files.push({ ...entry, SHA256: digest(body), Size: body.length });
    if (!directory) continue;
    const parts = entry.Path.split('/');
    let parent = filesRoot;
    for (const component of parts.slice(0, -1)) {
      parent = join(parent, component);
      await mkdir(parent, { recursive: true, mode: 0o755 });
      await chmod(parent, 0o755);
    }
    const target = join(parent, parts.at(-1));
    await writeFile(target, body, { flag: 'wx', mode: 0o444 });
    await chmod(target, 0o444);
  }
  const manifest = { Version: 2, MissionID: missionID, TaskID: taskID, BaseSHA: baseSHA,
    Files: files, WritablePaths: [...writablePaths].sort() };
  return { SourceSHA256: digest(JSON.stringify(manifest)), Manifest: manifest };
}

export async function verifyMissionWorkerSource(directory, { SourceSHA256, MissionID, TaskID, BaseSHA, signal, ownerUID }) {
  const check = async (target, directoryExpected) => {
    const info = await lstat(target);
    if (!(directoryExpected ? info.isDirectory() : info.isFile()) ||
        ownerUID != null && (info.uid !== ownerUID || info.mode & 0o022)) throw new Error('CODEX_WORKER_SOURCE_UNTRUSTED');
    return info;
  };
  const boundedRead = async (target, limit) => {
    const info = await check(target, false);
    if (info.size > limit) throw new Error('CODEX_WORKER_SOURCE_SIZE');
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino || current.dev !== info.dev ||
          current.size !== info.size) throw new Error('CODEX_WORKER_SOURCE_UNTRUSTED');
      return await handle.readFile({ signal });
    } finally { await handle.close(); }
  };
  await check(directory, true);
  const raw = await boundedRead(join(directory, 'manifest.json'), 24_576);
  if (digest(raw) !== SourceSHA256) throw new Error('CODEX_WORKER_SOURCE_DRIFT');
  const manifest = JSON.parse(raw);
  if (![1, 2].includes(manifest.Version) || manifest.MissionID !== MissionID || manifest.TaskID !== TaskID ||
      manifest.BaseSHA !== BaseSHA || !Array.isArray(manifest.Files) || !manifest.Files.length || manifest.Files.length > 32) {
    throw new Error('CODEX_WORKER_SOURCE_SCOPE');
  }
  const names = manifest.Files.map(file => file?.Path);
  if (!names.every(sourcePath) || new Set(names.map(name => name.toLowerCase())).size !== names.length ||
      (manifest.Version === 2 && !validWrites(manifest.WritablePaths, names))) throw new Error('CODEX_WORKER_SOURCE_SCOPE');
  const filesRoot = join(directory, 'files');
  await check(filesRoot, true);
  // Reject extra leaves, empty directories, links and out-of-scope siblings.
  const layout = new Map([[directory, new Set(['files', 'manifest.json'])]]);
  for (const name of names) {
    let parent = filesRoot;
    for (const component of name.split('/')) {
      if (!layout.has(parent)) layout.set(parent, new Set());
      layout.get(parent).add(component);
      parent = join(parent, component);
    }
  }
  for (const [parent, expected] of layout) {
    await check(parent, true);
    const entries = await readdir(parent);
    if (entries.length !== expected.size || entries.some(name => !expected.has(name))) throw new Error('CODEX_WORKER_SOURCE_EXTRA');
  }
  let bytes = 0;
  for (const file of manifest.Files) {
    signal?.throwIfAborted();
    if (!allowedPath(file.Path) || !Number.isSafeInteger(file.Size) || file.Size < 0 ||
        bytes + file.Size > maxBytes) throw new Error('CODEX_WORKER_SOURCE_SCOPE');
    if (file.Create === true && (file.GitBlob !== null || file.Executable !== false || file.Size !== 0 ||
        !manifest.WritablePaths?.includes(file.Path))) throw new Error('CODEX_WORKER_SOURCE_SCOPE');
    const parts = file.Path.split('/');
    let parent = filesRoot;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      await check(parent, true);
    }
    const body = await boundedRead(join(parent, parts.at(-1)), file.Size);
    if (body.length !== file.Size || digest(body) !== file.SHA256) throw new Error('CODEX_WORKER_SOURCE_DRIFT');
    safeContent(body);
    bytes += body.length;
  }
  return manifest;
}
