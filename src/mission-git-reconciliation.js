// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const git = async (cwd, args) => exec('git', args, { cwd, windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 })
  .then((result) => result.stdout.trim(), () => null);

export const isAncestor = async (repo, ancestor, descendant = 'HEAD') =>
  (await git(repo, ['merge-base', '--is-ancestor', ancestor, descendant])) !== null;

export const reconcileMerge = async (repo, { source, target = 'HEAD' } = {}) => {
  if (typeof source !== 'string' || source.length === 0) return { State: 'UNKNOWN', Reason: 'SOURCE_REQUIRED' };
  const sourceHead = await git(repo, ['rev-parse', '--verify', `${source}^{commit}`]);
  if (sourceHead === null) return { State: 'UNKNOWN', Reason: 'SOURCE_MISSING', SourceHead: null, Target: null };
  const targetHead = await git(repo, ['rev-parse', '--verify', `${target}^{commit}`]);
  if (targetHead === null) return { State: 'UNKNOWN', Reason: 'TARGET_MISSING', SourceHead: sourceHead, Target: null };
  const merged = await isAncestor(repo, sourceHead, targetHead);
  return { State: merged ? 'MERGED' : 'NOT_MERGED', SourceHead: sourceHead, Target: targetHead };
};

export const reconcileCommit = async (worktree, { expectedHead = null, resultHead = null } = {}) => {
  if (typeof worktree !== 'string' || worktree.length === 0) return { State: 'UNKNOWN', Reason: 'WORKTREE_REQUIRED' };
  const head = await git(worktree, ['rev-parse', 'HEAD']);
  if (head === null) return { State: 'UNAVAILABLE', Reason: 'GIT_UNAVAILABLE', HEAD: null };
  const status = await git(worktree, ['status', '--porcelain']);
  const dirty = status === null ? null : status.length > 0;
  if (expectedHead !== null && head === expectedHead) return { State: 'ABSENT', HEAD: head, Dirty: dirty };
  const subject = await git(worktree, ['log', '-1', '--format=%s']);
  return { State: resultHead !== null && head === resultHead ? 'COMMITTED' : 'ADVANCED', HEAD: head,
    Subject: subject, Dirty: dirty };
};

