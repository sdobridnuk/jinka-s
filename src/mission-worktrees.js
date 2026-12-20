// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { gitCommitSHA, journalGitEffect, verifyGitDestination } from './mission-git-operations.js';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', args, { cwd, windowsHide: true, maxBuffer: 1024 * 1024 })).stdout.trim();
const id = (value) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)) throw new Error(`Invalid worktree ID: ${value}`);
  return value;
};
const comparable = (path) => {
  let absolute = resolve(path);
  try { absolute = realpathSync.native(absolute); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};
const listed = async (repo) => {
  const raw = await git(repo, 'worktree', 'list', '--porcelain');
  return raw.split(/\r?\n\r?\n/).filter(Boolean).map((block) => {
    const lines = block.split(/\r?\n/);
    const branch = lines.find((line) => line.startsWith('branch '))?.slice(7);
    const match = branch?.match(/^refs\/heads\/jinka\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/([^/]+)$/);
    return { path: lines.find((line) => line.startsWith('worktree '))?.slice(9), branch,
      missionID: match?.[1] ?? null, taskID: match?.[2] ?? null };
  });
};

const locks = new Map();
const serialize = (key, operation) => {
  const previous = locks.get(key) ?? Promise.resolve();
  const running = previous.then(operation, operation);
  const guarded = running.catch(() => {});
  locks.set(key, guarded);
  guarded.then(() => { if (locks.get(key) === guarded) locks.delete(key); });
  return running;
};

async function readCommitPatch(repo, range, offset) {
  const limit = 65536;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid committed diff offset');
  const child = spawn('git', [...range,'--no-ext-diff','--no-textconv','--'], {cwd:repo,windowsHide:true,stdio:['ignore','pipe','ignore']});
  const finished = new Promise((resolve,reject) => { child.once('error',reject); child.once('close',resolve); });
  child.stdout.setEncoding('utf8');
  let seen = 0, patch = '';
  const read = async () => {
    for await (const chunk of child.stdout) {
      if (seen + chunk.length > offset && patch.length < limit)
        patch += chunk.slice(Math.max(0,offset-seen),Math.max(0,offset-seen)+limit-patch.length);
      seen += chunk.length;
    }
  };
  const [,code] = await Promise.all([read(),finished]);
  if (code !== 0 || offset > seen) throw new Error('Committed patch unavailable');
  if (/[\uD800-\uDBFF]$/u.test(patch)) patch = patch.slice(0,-1);
  const next = offset + patch.length;
  return {Patch:patch,PatchOffset:offset,NextPatchOffset:next < seen ? next : null};
}

export function taskCommitRange(missionID, task, journal) {
  if (task.VerifiedEvidence?.AcceptedHead) return [task.VerifiedEvidence.AcceptedHead,task.Commitment?.BaseCommit];
  if (!task.ExecutionID || journal?.Findings?.length) return [];
  const commits = Object.values(journal?.Operations ?? {}).filter(op => op.MissionID === missionID &&
    op.TaskID === task.TaskID && op.ExecutionID === task.ExecutionID && op.OperationType === 'GIT_COMMIT' &&
    op.State === 'SUCCEEDED' && op.GitRef === 'refs/heads/jinka/' + missionID + '/' + task.TaskID);
  if (commits.length !== 1) return [];
  return [commits[0].ObservedSHA,commits[0].BeforeSHA];
}

export const missionWorktrees = (repository, base) => {
  const repo = resolve(repository);
  const root = resolve(base);
  return Object.freeze({
    list: () => listed(repo),
    ensure: (missionID, taskID, baseRef = 'HEAD', journalDirectory = null) => serialize(repo, async () => {
      const branch = `jinka/${id(missionID)}/${id(taskID)}`;
      const path = join(root, missionID, taskID);
      const entries = await listed(repo);
      const existing = entries.find((entry) => comparable(entry.path) === comparable(path));
      if (existing) {
        if (existing.branch !== `refs/heads/${branch}`) throw new Error(`Worktree branch conflict at ${path}`);
        return { path, branch, reused: true, dirty: (await git(path, 'status', '--porcelain')) !== '' };
      }
      if (entries.some((entry) => entry.branch === `refs/heads/${branch}`)) throw new Error(`Branch already used by another worktree: ${branch}`);
      try { await stat(path); throw new Error(`Refusing to overwrite existing directory: ${path}`); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      await mkdir(dirname(path), { recursive: true });
      const ref = `refs/heads/${branch}`;
      const [refs, baseSHA] = await Promise.all([
        git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', ref),
        gitCommitSHA(repo, baseRef).catch((error) => error)
      ]);
      const branchSHA = refs.split('\n').find((line) => line.startsWith(`${ref} `))?.trim().split(' ')[1];
      const start = branchSHA ?? baseSHA;
      if (start instanceof Error) throw start;
      const operation = { MissionID: missionID, TaskID: taskID, OperationType: 'GIT_WORKTREE_ADD',
        Repository: repo, WorktreePath: path, GitRef: ref, ExpectedSHA: start, SourceSHA: start };
      await journalGitEffect(journalDirectory, operation, () => branchSHA ?
        git(repo, 'worktree', 'add', path, branch) : git(repo, 'worktree', 'add', '-b', branch, path, start),
      () => verifyGitDestination(operation));
      return { path, branch, reused: false, dirty: false, BaseCommit: start };
    }),
    status: async (path) => git(path, 'status', '--porcelain'),
    head: async (path) => git(path, 'rev-parse', 'HEAD'),
    diff: async (missionID, taskID, commit, baseCommit, page = {}) => {
      const entry = (await listed(repo)).find((item) => item.missionID === id(missionID) && item.taskID === id(taskID));
      const offset = page?.offset ?? 0;
      if (offset && (!page?.commit || page.commit !== commit)) throw new Error('Recorded commit changed. Reopen Git details.');
      const committed = {};
      if (/^[0-9a-f]{40}$/iu.test(commit ?? '')) {
        committed.Commit = commit;
        try {
          const range = /^[0-9a-f]{40}$/iu.test(baseCommit ?? '') ? ['diff',baseCommit,commit] : ['show','--format=',commit];
          committed.PatchCommand = 'git ' + range.join(' ') + ' --';
          committed.Files = await git(repo, ...range, '--name-status', '--no-ext-diff', '--no-textconv', '--');
          Object.assign(committed,await readCommitPatch(repo,range,offset));
        } catch { committed.Error = 'Committed content unavailable'; }
      }
      if (!entry?.path && committed.Commit) return { ...committed, MissionID:missionID, TaskID:taskID, Status:'Worktree unavailable' };
      if (!entry?.path) throw new Error(`Worktree unavailable: ${missionID}/${taskID}`);
      const [status, staged, unstaged] = await Promise.all([
        git(entry.path, 'status', '--short'),
        git(entry.path, 'diff', '--cached', '--no-ext-diff', '--'),
        git(entry.path, 'diff', '--no-ext-diff', '--')
      ]);
      return { MissionID: missionID, TaskID: taskID, Branch: entry.branch,
        ...committed, Status: status, Staged: staged.slice(0, 65536), Unstaged: unstaged.slice(0, 65536) };
    }
  });
};
