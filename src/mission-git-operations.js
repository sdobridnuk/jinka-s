// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from 'node:crypto';
import { realpath, open, unlink, copyFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { recordOperation, readOperationJournal } from './mission-evidence.js';

const exec = promisify(execFile);
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const git = (cwd, ...args) => exec('git', args, { cwd, windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 })
  .then(({ stdout }) => stdout.trim(), () => null);
export const gitCommitSHA = async (cwd, ref = 'HEAD') => {
  const result = await git(cwd, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
  if (!sha.test(result)) throw new Error(`Cannot resolve Git commit: ${ref}`);
  return result;
};
export const gitBranchRef = async (cwd) => {
  const ref = await git(cwd, 'symbolic-ref', '--quiet', 'HEAD');
  if (!ref?.startsWith('refs/heads/')) throw new Error('Git worktree is not on a branch');
  return ref;
};
export const gitReflogEnv = (operation) => operation.OperationID ?
  { ...process.env, GIT_REFLOG_ACTION: operation.OperationID } : undefined;

export const gitIndexDigest = async (cwd) => {
  const result = await git(cwd, 'ls-files', '--stage', '-z');
  if (result === null) throw new Error('Cannot inspect the Git index');
  return createHash('sha256').update(result).digest('hex');
};

const pathKey = (path) => process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
const registeredWorktree = async (operation) => {
  const [registered, path] = await Promise.all([
    git(operation.Repository, 'worktree', 'list', '--porcelain', '-z'),
    realpath(operation.WorktreePath).catch(() => null)
  ]);
  if (!path || registered === null) return null;
  for (const entry of registered.split('\0\0')) {
    const fields = entry.split('\0');
    const matches = fields[0].startsWith('worktree ') && pathKey(fields[0].slice(9)) === pathKey(path) &&
      fields.includes(`branch ${operation.GitRef}`) && !fields.some((field) => field.startsWith('prunable'));
    if (matches) return { path, head: fields.find((field) => field.startsWith('HEAD '))?.slice(5) ?? null };
  }
  return null;
};

const atDestination = async (operation) => {
  if (operation.OperationType === 'GIT_WORKTREE_ADD') {
    const [registered, branch, top, observed] = await Promise.all([
      registeredWorktree(operation),
      git(operation.WorktreePath, 'symbolic-ref', 'HEAD'),
      git(operation.WorktreePath, 'rev-parse', '--show-toplevel'),
      gitCommitSHA(operation.WorktreePath).catch(() => null)
    ]);
    return registered && top && pathKey(registered.path) === pathKey(top) &&
      branch === operation.GitRef && observed === registered.head ? observed : null;
  }
  if (operation.OperationType === 'GIT_BASE_ADVANCE' &&
    await git(operation.Repository, '--no-optional-locks', 'status', '--porcelain') !== '') return null;
  const cwd = operation.WorktreePath ?? operation.Repository;
  const ref = ['GIT_BASE_ADVANCE', 'GIT_WORKER_CHECKPOINT'].includes(operation.OperationType) ? operation.GitRef : 'HEAD';
  return gitCommitSHA(cwd, ref).catch(() => null);
};

export const exactCommitTransition = async (operation, observed) => {
  const { OperationID, OperationType, WorktreePath: cwd, GitRef, BeforeSHA, SourceSHA, IndexBefore } = operation;
  if (!/^git:[a-f0-9-]{36}$/.test(OperationID) || !GitRef?.startsWith('refs/heads/') ||
    !sha.test(observed) || !sha.test(BeforeSHA) || BeforeSHA === observed) return false;
  const [ref, reflog, parents, mergeHead] = await Promise.all([
    gitBranchRef(cwd).catch(() => null),
    git(cwd, 'reflog', 'show', '-2', '--format=%H%x00%gs', GitRef),
    git(cwd, 'show', '-s', '--format=%P', observed),
    git(cwd, 'rev-parse', '--quiet', '--verify', 'MERGE_HEAD')
  ]);
  const [latest = '', predecessor = ''] = (reflog ?? '').split(/\r?\n/);
  if (ref !== GitRef || !latest.startsWith(`${observed}\0${OperationID}:`) ||
    !predecessor.startsWith(`${BeforeSHA}\0`)) return false;
  if (OperationType === 'GIT_MERGE') {
    if (!sha.test(SourceSHA) || parents !== `${BeforeSHA} ${SourceSHA}`) return false;
    if (mergeHead) {
      const mergeHeadPath = await git(cwd, 'rev-parse', '--git-path', 'MERGE_HEAD');
      if (!mergeHeadPath || (await readFile(resolve(cwd, mergeHeadPath), 'utf8').catch(() => '')).trim() !== SourceSHA)
        return false;
    }
    return await git(cwd, 'diff-index', '--cached', '--quiet', observed, '--') !== null;
  }
  return !mergeHead && parents === BeforeSHA && /^[a-f0-9]{64}$/.test(IndexBefore) &&
    await gitIndexDigest(cwd).catch(() => null) === IndexBefore &&
    await git(cwd, 'diff-index', '--cached', '--quiet', observed, '--') !== null;
};

export async function completeInterruptedCommit(operation, scratch, verifyStaged) {
  const { WorktreePath: cwd, GitRef, BeforeSHA, IndexBefore, OperationID } = operation;
  const indexPath = await git(cwd, 'rev-parse', '--git-path', 'index');
  if (!indexPath || process.env.GIT_INDEX_FILE) throw gitRecoveryError(operation);
  const indexLocation = resolve(cwd, indexPath);
  const indexLock = indexLocation + '.lock';
  const oldLock = await readFile(indexLock,'utf8').catch(error=>{ if(error.code!=='ENOENT') throw error; return null; });
  if (oldLock !== null) {
    const match = /^jinka-worker-acceptance (git:[a-f0-9-]{36}) ([1-9][0-9]*)$/u.exec(oldLock);
    if (match?.[1] !== OperationID) throw gitRecoveryError(operation);
    try { process.kill(Number(match[2]),0); throw gitRecoveryError(operation); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    await unlink(indexLock);
  }
  const head = await gitCommitSHA(cwd);
  if (head !== BeforeSHA) {
    if (await exactCommitTransition(operation, head)) return head;
    throw gitRecoveryError(operation);
  }
  const handle = await open(indexLock, 'wx');
  try {
    await handle.writeFile('jinka-worker-acceptance ' + OperationID + ' ' + process.pid);
    await handle.sync();
    const check = async () => {
      const messages = await git(cwd, 'reflog', 'show', '--format=%gs', GitRef);
      if (messages === null || messages.includes(OperationID) || await gitCommitSHA(cwd) !== BeforeSHA ||
          await gitBranchRef(cwd) !== GitRef || await gitIndexDigest(cwd) !== IndexBefore ||
          await git(cwd, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')) throw gitRecoveryError(operation);
      await verifyStaged();
    };
    await check();
    const copiedIndex = join(scratch, 'staged.index');
    await copyFile(indexLocation, copiedIndex);
    const gitExec = (args, env) => exec('git', args, { cwd, env, windowsHide: true, timeout: 10000 }).then(r => r.stdout.trim());
    const tree = await gitExec(['write-tree'], { ...process.env, GIT_INDEX_FILE: copiedIndex });
    const commit = await gitExec(['commit-tree', tree, '-p', BeforeSHA, '-m', 'Jinka task ' + operation.TaskID]);
    await check();
    await gitExec(['update-ref', '--create-reflog', '-m', OperationID + ': recover worker commit', GitRef, commit, BeforeSHA]);
    if (!await exactCommitTransition(operation, commit)) throw gitRecoveryError(operation);
    return commit;
  } finally {
    await handle.close();
    await unlink(indexLock);
  }
}

export const verifyGitDestination = async (operation) => {
  const observed = operation.OperationType === 'GIT_WORKTREE_ADD' ?
    (await registeredWorktree(operation))?.head : await atDestination(operation);
  if (observed !== operation.ExpectedSHA) throw new Error('Git destination differs from the expected SHA');
  return { ObservedSHA: observed };
};

export const gitRecoveryError = (operation) => Object.assign(
  new Error(`GIT_RECOVERY_REQUIRED: ${operation.OperationType} ${operation.OperationID}`), { gitRecoveryRequired: true });

export const pendingGitOperations = async (directory) => {
  const journal = await readOperationJournal(directory);
  if (journal.Findings.length) throw gitRecoveryError({ OperationID: 'journal', OperationType: 'INVALID_HISTORY' });
  return Object.values(journal.Operations).filter((operation) => operation.OperationType?.startsWith('GIT_') &&
    ['STARTED', 'UNCERTAIN'].includes(operation.State));
};

export const reconcileGitOperations = async (directory) => {
  const pending = await pendingGitOperations(directory);
  const unresolved = [];
  for (const operation of pending) {
    const observed = await atDestination(operation);
    const exact = ['GIT_WORKTREE_ADD', 'GIT_BASE_ADVANCE', 'GIT_WORKER_CHECKPOINT'].includes(operation.OperationType) &&
      sha.test(operation.ExpectedSHA) && observed === operation.ExpectedSHA;
    const receipt = ['GIT_COMMIT', 'GIT_MERGE'].includes(operation.OperationType) &&
      await exactCommitTransition(operation, observed);
    if (exact || receipt) {
      await recordOperation(directory, { ...operation, State: 'SUCCEEDED', ObservedSHA: observed,
        Reason: receipt ? 'EXACT_REFLOG_TRANSITION' : 'EXACT_DESTINATION_RECONCILED',
        ReconciledAt: new Date().toISOString(), FinishedAt: new Date().toISOString() });
    } else {
      if (operation.State === 'STARTED') await recordOperation(directory, { ...operation, State: 'UNCERTAIN',
        ObservedSHA: observed, Reason: 'NO_EXACT_TERMINAL_PROOF', FinishedAt: new Date().toISOString() });
      unresolved.push({ ...operation, State: 'UNCERTAIN', ObservedSHA: observed });
    }
  }
  return unresolved;
};

export const journalGitEffect = async (directory, descriptor, effect, verify = async () => ({})) => {
  if (!directory) return effect(descriptor);
  const started = { ...descriptor, OperationID: `git:${randomUUID()}`, State: 'STARTED', StartedAt: new Date().toISOString() };
  await recordOperation(directory, started);
  let result;
  let evidence;
  try {
    result = await effect(started);
    evidence = await verify(result);
  } catch (error) {
    const expected = await atDestination(started);
    await recordOperation(directory, { ...started, State: error.gitConflict ? 'FAILED' : 'UNCERTAIN',
      Reason: error.gitConflict ? 'MERGE_CONFLICT' : 'GIT_EFFECT_OR_VERIFICATION_FAILED',
      ObservedSHA: expected, FinishedAt: new Date().toISOString() });
    if (error.gitConflict) throw error;
    throw Object.assign(gitRecoveryError(started), { cause: error });
  }
  await recordOperation(directory, { ...started, ...evidence, State: 'SUCCEEDED', FinishedAt: new Date().toISOString() })
    .catch((error) => { throw Object.assign(gitRecoveryError(started), { cause: error }); });
  return result;
};
