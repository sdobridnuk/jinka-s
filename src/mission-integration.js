// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agent } from './agent.js';
import { ranNoTests } from './mission-executor.js';
import { missionWorktrees } from './mission-worktrees.js';
import { acceptedEvidenceFindings } from './mission-commitments.js';
import { missionOutputStore } from './mission-output.js';
import { isAncestor } from './mission-git-reconciliation.js';
import { gitBranchRef, gitCommitSHA, gitRecoveryError, gitReflogEnv, journalGitEffect, reconcileGitOperations,
  verifyGitDestination } from './mission-git-operations.js';

const exec = promisify(execFile);
const run = async (cwd, command, args, env) => exec(command, args, { cwd, windowsHide: true, maxBuffer: 1024 * 1024, env });
const runContained = (cwd, command, args, signal, processContainment, env) => new Promise((resolve, reject) => {
  const child = agent(command, { processContainment, env }).start(args, signal, cwd);
  const stdout = []; const stderr = [];
  let bytes = 0;
  const collect = (chunks) => (chunk) => {
    bytes += chunk.length;
    if (bytes <= 1024 * 1024) chunks.push(chunk);
    else child.kill();
  };
  child.stdout.on('data', collect(stdout)); child.stderr.on('data', collect(stderr));
  child.stdin.on('error', () => {}); child.stdin.end();
  child.once('error', reject);
  child.once('close', (code) => {
    if (code === 0 && !signal.aborted && bytes <= 1024 * 1024) resolve({ stdout: Buffer.concat(stdout).toString('utf8') });
    else reject(Object.assign(new Error(signal.reason?.message || Buffer.concat(stderr).toString('utf8') ||
      'Integration command failed'), { processOutcome: child.processOutcome }));
  });
});

const ancestors = (state, ids) => {
  const byID = new Map(state.Tasks.map((task) => [task.TaskID, task]));
  const visited = new Set();
  const ordered = [];
  const visit = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    const task = byID.get(id);
    if (!task) throw new Error(`Unknown integration dependency: ${id}`);
    task.Dependencies.forEach(visit);
    if (task.Kind !== 'integration' && task.GitBranch) ordered.push(task);
  };
  ids.forEach(visit);
  return ordered;
};

export const missionIntegration = (store, repository, worktreeBase, { baseRef = 'HEAD', review = async () => true,
  advanceBase = false, contain = false, processContainment, candidate = null } = {}) => {
  const manager = missionWorktrees(repository, worktreeBase);
  return Object.freeze({
    run: async (taskID, signal) => {
      signal.throwIfAborted();
      const execute = (cwd, command, args, env) => contain ?
        runContained(cwd, command, args, signal, processContainment, env) : run(cwd, command, args, env);
      const git = async (cwd, ...args) => (await execute(cwd, 'git', args)).stdout.trim();
      const directory = store.directory();
      const [uncertain] = await reconcileGitOperations(directory);
      if (uncertain) throw gitRecoveryError(uncertain);
      const state = await store.load();
      const task = state.Tasks.find((entry) => entry.TaskID === taskID && entry.Kind === 'integration');
      if (!task) throw new Error(`Unknown integration task: ${taskID}`);
      const sources = ancestors(state, task.Dependencies);
      if (sources.some((source) => source.Status !== 'SUCCESS' || !source.Verification?.Tests || !source.Verification?.Artifacts)) {
        throw new Error('Integration requires verified successful dependencies');
      }
      const findings = await acceptedEvidenceFindings({ ...state, Tasks: sources });
      if (findings.length) {
        await missionOutputStore(join(directory, 'output.jsonl')).append({ MissionID: state.MissionID, TaskID: taskID,
          EventType: 'INTEGRATION_EVIDENCE_REJECTED', Payload: { Findings: findings }, Provenance: 'controller' });
        throw new Error('Integration dependencies have stale or conflicting evidence');
      }
      await candidate?.sources(state,task,sources,directory);
      const integrationPath = join(worktreeBase,state.MissionID,taskID);
      await candidate?.tree(state.MissionID,taskID,integrationPath,false);
      await store.transition(taskID, 'CLAIMED');
      const tree = await manager.ensure(state.MissionID, taskID, baseRef, directory);
      await candidate?.tree(state.MissionID,taskID,tree.path,true);
      await store.transition(taskID, 'RUNNING', { GitBranch: tree.branch, GitWorktree: tree.path });
      try {
        signal.throwIfAborted();
        if (tree.dirty) throw new Error('Integration worktree is dirty; preserve it for review');
        for (const source of sources) {
          signal.throwIfAborted();
          if (await git(source.GitWorktree, 'status', '--porcelain')) throw new Error(`Source worktree is dirty: ${source.TaskID}`);
          const sourceSHA = await gitCommitSHA(source.GitWorktree, source.GitBranch);
          if (source.VerifiedEvidence?.AcceptedHead && sourceSHA !== source.VerifiedEvidence.AcceptedHead) {
            throw new Error(`Source branch changed after evidence acceptance: ${source.TaskID}`);
          }
          const before = await gitCommitSHA(tree.path);
          if (await isAncestor(tree.path, sourceSHA, before)) continue;
          const ref = await gitBranchRef(tree.path);
          if (ref !== `refs/heads/${tree.branch}`) throw new Error('Git integration worktree branch changed');
          const operation = { MissionID: state.MissionID, TaskID: taskID, OperationType: 'GIT_MERGE',
            WorktreePath: tree.path, GitRef: ref, BeforeSHA: before, SourceSHA: sourceSHA };
          await journalGitEffect(directory, operation, async (started) => {
            if (await gitCommitSHA(tree.path) !== before || await gitBranchRef(tree.path) !== ref) {
              throw new Error('Git merge base changed');
            }
            try {
              await execute(tree.path, 'git', ['-c', 'core.logAllRefUpdates=true', 'merge', '--no-ff', '--no-edit',
                '-m', `Integrate ${source.TaskID}`, sourceSHA], gitReflogEnv(started));
            } catch (error) {
              const unmerged = await git(tree.path, 'diff', '--name-only', '--diff-filter=U').catch(() => '');
              error.gitConflict = Boolean(unmerged) && await gitCommitSHA(tree.path, 'MERGE_HEAD').catch(() => null) === sourceSHA;
              throw error;
            }
          }, async () => {
            const observed = await gitCommitSHA(tree.path);
            if (await git(tree.path, 'show', '-s', '--format=%P', observed) !== `${before} ${sourceSHA}`) {
              throw new Error('Unexpected Git merge parents');
            }
            return { ObservedSHA: observed };
          });
        }
        await store.transition(taskID, 'REVIEW', { CurrentStep: 'integration tests' });
        await store.transition(taskID, 'INTEGRATION');
        const verifiedHead = candidate ? await gitCommitSHA(tree.path) : null;
        const tests = [];
        for (const item of task.Acceptance.tests ?? []) {
          signal.throwIfAborted();
          const command = typeof item === 'string' ? { command: item, args: [] } : item;
          const result = await execute(tree.path, command.command, command.args ?? []).then(() => 0, (error) => {
            if (error.processOutcome?.RecoveryRequired) throw error;
            return 1;
          });
          tests.push(result);
        }
        signal.throwIfAborted();
        const approved = tests.every((code) => code === 0) && await review(task, tree, sources);
        signal.throwIfAborted();
        if (!approved) throw new Error('Integration tests or reviewer failed');
        if (candidate) {
          const {stdout}=await execute(tree.path,process.execPath,['--test','--test-reporter=tap']);
          if (ranNoTests(stdout) || !/^# tests [1-9]\d*\s*$/mu.test(stdout))
            throw new Error('Candidate must run at least one Node test');
          await execute(tree.path,process.execPath,[fileURLToPath(new URL('./s01-functional-check.js',import.meta.url))]);
          if (await gitCommitSHA(tree.path)!==verifiedHead || await git(tree.path,'status','--porcelain'))
            throw new Error('Candidate code changed during functional verification');
        }
        let base = { Advanced: false, Reason: null };
        if (advanceBase) {
          await candidate?.check(state.MissionID);
          if (await git(repository, 'status', '--porcelain') !== '') base.Reason = 'DIRTY_WORKTREE';
          else {
            const current = await git(repository, 'rev-parse', '--abbrev-ref', 'HEAD');
            const target = baseRef === 'HEAD' ? current : baseRef;
            const gitRef = `refs/heads/${target}`;
            const original = await gitCommitSHA(repository, gitRef);
            const expected = await gitCommitSHA(tree.path);
            if (candidate && (target !== candidate.Branch || original !== candidate.BaseSHA || expected !== verifiedHead || expected === original ||
                !await isAncestor(repository,original,expected))) throw new Error('Candidate baseline or result changed');
            if (expected !== original) {
              const operation = { MissionID: state.MissionID, TaskID: taskID, OperationType: 'GIT_BASE_ADVANCE',
                Repository: repository, GitRef: gitRef, BeforeSHA: original, SourceSHA: expected, ExpectedSHA: expected };
              await journalGitEffect(directory, operation, async started => {
                if (await gitCommitSHA(repository, gitRef) !== original) throw new Error('Git base ref changed');
                if (await git(repository, 'rev-parse', '--abbrev-ref', 'HEAD') !== current ||
                  await git(repository, 'status', '--porcelain') !== '') throw new Error('Owner worktree changed');
                if (candidate) {
                  await candidate.check(state.MissionID);
                  await execute(repository,'git',['update-ref','-m',started.OperationID,gitRef,expected,original],gitReflogEnv(started));
                } else if (current === target) await git(repository, 'merge', '--ff-only', '--no-edit', expected);
                else await git(repository, 'fetch', '.', `${expected}:${gitRef}`);
              }, () => verifyGitDestination(operation));
            }
            base = { Advanced: true, Reason: null, Branch: target, Commit: expected };
          }
        }
        if (candidate && !base.Advanced) throw new Error('Candidate branch did not advance');
        await store.transition(taskID, 'SUCCESS', { ExitCode: 0, Verification: { Artifacts: true, Tests: true, Reviewer: true },
          ResultArtifacts: [tree.path], BaseAdvanced: base.Advanced, BaseAdvanceReason: base.Reason,
          BaseCommit: base.Commit ?? null, ...(candidate ? {ProductOutcome:{Status:'WORKING_SOFTWARE',
            Commit:base.Commit, Checks:['HTTP CRUD','invalid input','not found','README present','Node tests'], Artifact:tree.path}} : {}) });
        return { status: 'SUCCESS', branch: tree.branch, path: tree.path, sources: sources.map((source) => source.TaskID),
          baseAdvanced: base.Advanced, baseCommit: base.Commit ?? null };
      } catch (error) {
        if (error.gitRecoveryRequired) throw error;
        if (error.processOutcome?.RecoveryRequired) {
          await store.patch(taskID, { ProcessOutcome: error.processOutcome });
          throw error;
        }
        const conflict = (await run(tree.path, 'git', ['diff', '--name-only', '--diff-filter=U'])
          .then(({ stdout }) => stdout.trim(), () => '')) !== '';
        await store.transition(taskID, 'FAILED', { ExitCode: 1, FailureReason: conflict ? 'MERGE_CONFLICT' : error.message });
        if (conflict) await store.add([{ TaskID: `${taskID}-resolve-1`, ParentTaskID: taskID,
          Title: `Resolve merge conflict for ${taskID}`, Description: error.message, Kind: 'coding',
          Dependencies: task.Dependencies, AssignedProfileID: task.AssignedProfileID,
          Acceptance: { artifacts: [], tests: [] } }]);
        return { status: 'FAILED', reason: conflict ? 'MERGE_CONFLICT' : error.message, path: tree.path };
      }
    }
  });
};

