// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { journalGitEffect, reconcileGitOperations, verifyGitDestination } from './mission-git-operations.js';
import { containsCredentialMarker, isCredentialPath } from './mission-project-memory.js';
import { missionWorktrees } from './mission-worktrees.js';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const pathPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const maxBytes = 4 * 1024 * 1024;
const invalid = () => new Error('CODEX_WORKER_RESULT_SCOPE');

async function workspaceFiles(root, prefix = '', remaining = { count: 160 }) {
  const found = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? prefix + '/' + entry.name : entry.name;
    if (--remaining.count < 0 || !pathPattern.test(path) || path.length > 180) throw invalid();
    if (entry.isDirectory()) found.push(...await workspaceFiles(root, path, remaining));
    else if (entry.isFile()) found.push(path);
    else throw invalid();
  }
  return found;
}

function scopeFrom(manifest, binding) {
  if (!id.test(binding.ExecutionID ?? '') || !id.test(binding.MissionID ?? '') || !id.test(binding.TaskID ?? '') ||
      manifest.MissionID !== binding.MissionID || manifest.TaskID !== binding.TaskID || manifest.BaseSHA !== binding.BaseSHA ||
      !/^[a-f0-9]{40}$/.test(binding.BaseSHA ?? '') || digest(JSON.stringify(manifest)) !== binding.InputSHA256) throw invalid();
  return { ExecutionID: binding.ExecutionID, MissionID: binding.MissionID, TaskID: binding.TaskID,
    BaseSHA: binding.BaseSHA, InputSHA256: binding.InputSHA256 };
}

function requireWritable(manifest, path, body) {
  if (manifest.Version !== 2 || !Array.isArray(manifest.WritablePaths) || !manifest.WritablePaths.includes(path) ||
      /(?:^|\/)(?:AGENTS\.md|CODEOWNERS|CLAUDE\.md|GEMINI\.md)$/i.test(path) || isCredentialPath(path) ||
      body.includes(0) || containsCredentialMarker(body.toString('utf8'))) throw invalid();
}

// The platform owner must freeze the exact Worker before reading its writable copy.
export async function collectMissionWorkerEdits({ workspace, manifest, binding, signal, now = Date.now }) {
  signal?.throwIfAborted();
  const Scope = scopeFrom(manifest, binding);
  const allowed = new Map(manifest.Files.map(file => [file.Path, file]));
  const paths = (await workspaceFiles(workspace)).sort();
  if (paths.length !== allowed.size || paths.some(path => !allowed.has(path))) throw invalid();
  let bytes = 0;
  const Edits = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    const file = await open(join(workspace, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || bytes + info.size > maxBytes) throw invalid();
      const body = await file.readFile({ signal });
      if (body.length !== info.size) throw invalid();
      bytes += body.length;
      const SHA256 = digest(body);
      if (SHA256 !== allowed.get(path).SHA256) {
        requireWritable(manifest, path, body);
        Edits.push({ Path: path, SHA256, Base64: body.toString('base64') });
      }
    } finally { await file.close(); }
  }
  const Result = { Version: 1, Scope, CapturedAt: new Date(now()).toISOString(), Edits };
  return { Result, SHA256: digest(JSON.stringify(Result)) };
}

function verifiedEdits(bundle, captureSHA256, manifest, binding) {
  if (!bundle?.Result || bundle.SHA256 !== captureSHA256 || digest(JSON.stringify(bundle.Result)) !== captureSHA256) {
    throw new Error('CODEX_WORKER_RESULT_DIGEST');
  }
  const { Scope, Edits, Version, CapturedAt } = bundle.Result;
  const expected = scopeFrom(manifest, binding);
  if (Version !== 1 || Object.keys(expected).some(key => Scope?.[key] !== expected[key]) || !Array.isArray(Edits) ||
      !Edits.length || Edits.length > manifest.Files.length || !Number.isFinite(Date.parse(CapturedAt))) throw invalid();
  const allowed = new Map(manifest.Files.map(file => [file.Path, file]));
  let bytes = 0;
  return Edits.map(edit => {
    const original = allowed.get(edit?.Path);
    if (!original || !pathPattern.test(edit.Path) || typeof edit.Base64 !== 'string' ||
        edit.Base64.length > Math.ceil((maxBytes - bytes) / 3) * 4) throw invalid();
    const body = Buffer.from(edit.Base64, 'base64');
    bytes += body.length;
    if (bytes > maxBytes || body.toString('base64') !== edit.Base64 ||
        digest(body) !== edit.SHA256 || original.SHA256 === edit.SHA256) throw invalid();
    requireWritable(manifest, edit.Path, body);
    allowed.delete(edit.Path);
    return { original, body };
  });
}

export async function checkpointMissionWorkerEdits({ repository, worktreesDirectory, journalDirectory,
  manifest, binding, bundle, captureSHA256 }) {
  if (![repository, worktreesDirectory, journalDirectory].every(path => typeof path === 'string' && isAbsolute(path))) {
    throw invalid();
  }
  const edits = verifiedEdits(bundle, captureSHA256, manifest, binding);
  const { MissionID, TaskID, ExecutionID, BaseSHA } = bundle.Result.Scope;
  const trees = missionWorktrees(repository, worktreesDirectory);
  const originalRef = 'refs/heads/jinka/' + MissionID + '/' + TaskID;
  const staged = (await trees.list()).find(item => item.branch === originalRef);
  const path = await realpath(join(worktreesDirectory, MissionID, TaskID));
  if (!staged || await realpath(staged.path) !== path) throw invalid();
  const checkBase = async () => {
    if (await trees.head(path) !== BaseSHA || await trees.status(path)) throw new Error('CODEX_WORKER_CHECKPOINT_BASE_DRIFT');
  };
  await checkBase();
  const scratch = await mkdtemp(join(tmpdir(), 'jinka-worker-index-'));
  try {
    const processEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const env = { ...processEnv, GIT_INDEX_FILE: join(scratch, 'work.index'), GIT_NO_REPLACE_OBJECTS: '1',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
    const git = (args, gitEnv = env) => exec('git', ['--literal-pathspecs', '-c', 'core.hooksPath=' + scratch, ...args], {
      cwd: path, env: gitEnv, timeout: 5000, windowsHide: true
    }).then(reply => reply.stdout.trim());
    await git(['read-tree', BaseSHA]);
    for (const { original, body } of edits) {
      if (original.Create && (await git(['ls-tree', '-z', BaseSHA, '--', original.Path]))) throw invalid();
      const stagedFile = join(scratch, 'blob');
      await writeFile(stagedFile, body);
      const oid = await git(['hash-object', '-w', '--no-filters', stagedFile]);
      await git(['update-index', ...(original.Create ? ['--add'] : []), '--cacheinfo', [original.Executable ? '100755' : '100644', oid, original.Path].join(',')]);
    }
    const whitespace = process.platform === 'win32' ? await git(['config','--get','core.whitespace']).catch(error => {
      if (error.code === 1) return '';
      throw error;
    }) : '';
    const platformRules = process.platform === 'win32' ? ['-c','core.whitespace='+[whitespace,'cr-at-eol'].filter(Boolean).join(',')] : [];
    await git([...platformRules,'diff', '--cached', '--check', '--no-ext-diff', '--no-textconv', BaseSHA, '--']);
    const names = (await git(['diff', '--cached', '--name-only', '--no-renames', '-z', BaseSHA, '--'])).split('\0').filter(Boolean);
    const expected = edits.map(edit => edit.original.Path).sort();
    if (JSON.stringify(names.sort()) !== JSON.stringify(expected)) throw invalid();
    const tree = await git(['write-tree']);
    const date = bundle.Result.CapturedAt;
    const identity = { GIT_AUTHOR_NAME: 'Jinka Worker', GIT_AUTHOR_EMAIL: 'jinka@localhost',
      GIT_COMMITTER_NAME: 'Jinka Controller', GIT_COMMITTER_EMAIL: 'jinka@localhost',
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    const commit = await git(['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', BaseSHA,
      '-m', 'Jinka Worker checkpoint ' + TaskID, '-m', 'Captured-Result-SHA256: ' + captureSHA256], { ...env, ...identity });
    const ref = 'refs/heads/jinka-checkpoints/' + [MissionID, TaskID, ExecutionID].join('/');
    const operation = { MissionID, TaskID, ExecutionID, Repository: repository, WorktreePath: path, GitRef: ref,
      OperationType: 'GIT_WORKER_CHECKPOINT', ExpectedSHA: commit, BeforeSHA: BaseSHA, SourceSHA: captureSHA256 };
    const unresolved = await reconcileGitOperations(journalDirectory);
    if (unresolved.length) throw new Error('CODEX_WORKER_CHECKPOINT_RECOVERY_REQUIRED');
    const current = await git(['show-ref', '--hash', '--verify', ref]).catch(error => {
      if (error.code === 1 || error.code === 128 && /not a valid ref/.test(error.stderr ?? '')) return null;
      throw error;
    });
    if (current !== null && current !== commit) throw new Error('CODEX_WORKER_CHECKPOINT_CONFLICT');
    if (current === null) {
      await journalGitEffect(journalDirectory, operation, async () => {
        await checkBase();
        await git(['update-ref', '--create-reflog', ref, commit, '0'.repeat(40)]);
      }, () => verifyGitDestination(operation));
    }
    return { Commit: commit, Ref: ref, Paths: expected, Reused: current !== null };
  } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5 }); }
}

// Separate readback for the verifier. Compare the entire tree delta, modes and
// blob bytes to the sealed capture, with replacement objects disabled.
export async function verifyWorkerCommit({ repository, manifest, binding, bundle, captureSHA256, commit, signal }) {
  if (!isAbsolute(repository) || !/^[a-f0-9]{40}$/.test(commit)) throw invalid();
  const edits = verifiedEdits(bundle, captureSHA256, manifest, binding);
  const git = readGit(repository, signal);
  const ref = 'refs/heads/jinka-checkpoints/' + [binding.MissionID, binding.TaskID, binding.ExecutionID].join('/');
  if ((await git('rev-parse', '--verify', ref)).toString().trim() !== commit ||
      (await git('show', '-s', '--format=%P', commit)).toString().trim() !== binding.BaseSHA) throw invalid();
  const names = (await git('diff-tree', '--no-renames', '--no-ext-diff', '-r', '-z', '--name-only',
    '--no-commit-id', binding.BaseSHA, commit)).toString().split('\0').filter(Boolean).sort();
  if (JSON.stringify(names) !== JSON.stringify(edits.map(e => e.original.Path).sort())) throw invalid();
  for (const { original, body } of edits) {
    const blob = (await git('rev-parse', '--verify', commit + ':' + original.Path)).toString().trim();
    const mode = original.Executable ? '100755' : '100644';
    if ((await git('ls-tree', '-z', commit, '--', original.Path)).toString() !==
        mode + ' blob ' + blob + '\t' + original.Path + '\0' ||
        !(await git('cat-file', 'blob', blob)).equals(body)) throw invalid();
  }
  return { Commit: commit, Paths: names };
}

const readGit = (repository, signal) => async (...args) => (await exec(process.platform === 'win32' ? 'git.exe' : '/usr/bin/git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
    cwd: repository, signal, encoding: 'buffer', timeout: 3000, maxBuffer: maxBytes + 1024,
    env: { ...(process.platform === 'win32' ? { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot } : { PATH:'/usr/bin:/bin' }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_NO_LAZY_FETCH: '1' }
  })).stdout;

// Only produce the patch after verifying the exact parent, changed paths,
// Git blobs and the read-only staged manifest used by the Reviewer.
export async function verifiedReviewPatch({ repository, manifest, diff, signal }) {
  if (!diff || !Array.isArray(diff.Paths) || !diff.Paths.length) throw invalid();
  await verifyAssessmentSource({ repository, manifest, diff, signal });
  const patch = await readGit(repository, signal)('diff', '--no-ext-diff', '--no-textconv', '--no-color',
    '--no-renames', '--no-relative', '--unified=3', diff.Parent, manifest.BaseSHA, '--', ...diff.Paths);
  if (!patch.length || patch.length > 24576 || patch.includes(0)) throw invalid();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(patch);
  if (containsCredentialMarker(text) || /^Binary files /m.test(text)) throw invalid();
  return text;
}

export async function verifyAssessmentSource({ repository, manifest, diff, signal }) {
  const commit = manifest.BaseSHA;
  if (!isAbsolute(repository) || !/^[a-f0-9]{40}$/.test(commit) ||
      manifest.Version !== 2 || manifest.WritablePaths.length) throw invalid();
  return verifyManifestBlobs({ repository, manifest, diff, signal });
}

export async function verifyManifestBlobs({ repository, manifest, diff, signal }) {
  const commit = manifest.BaseSHA;
  if (!isAbsolute(repository) || !/^[a-f0-9]{40}$/.test(commit) || manifest.Version !== 2) throw invalid();
  const git = readGit(repository, signal);
  for (const file of manifest.Files) {
    if (file.Create === true) {
      if (diff || file.GitBlob !== null || file.Executable || file.Size !== 0 ||
          file.SHA256 !== digest(Buffer.alloc(0)) || !manifest.WritablePaths.includes(file.Path) ||
          (await git('ls-tree','-z',commit,'--',file.Path)).length) throw invalid();
      continue;
    }
    const mode = file.Executable ? '100755' : '100644';
    if (!/^[a-f0-9]{40}$/.test(file.GitBlob) ||
        (await git('ls-tree', '-z', commit, '--', file.Path)).toString() !==
          mode + ' blob ' + file.GitBlob + '\t' + file.Path + '\0' ||
        digest(await git('cat-file', 'blob', file.GitBlob)) !== file.SHA256) throw invalid();
  }
  if (diff) {
    if (!/^[a-f0-9]{40}$/.test(diff.Parent) ||
        (await git('show', '-s', '--format=%P', commit)).toString().trim() !== diff.Parent) throw invalid();
    const names = (await git('diff-tree', '--no-renames', '--no-ext-diff', '-r', '-z', '--name-only',
      '--no-commit-id', diff.Parent, commit)).toString().split('\0').filter(Boolean).sort();
    if (!names.length || JSON.stringify(names) !== JSON.stringify(diff.Paths) ||
        names.some(path => !manifest.Files.some(file => file.Path === path))) throw invalid();
  }
}
