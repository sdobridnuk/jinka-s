// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isCredentialPath } from './mission-project-memory.js';

const exec = promisify(execFile);
const workerBytes = 48 * 1024;
const reviewBytes = 112 * 1024;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export const ownerConstraints = (wish = '') => {
  const rules = [];
  let section = false;
  for (const line of wish.split(/\r?\n/)) {
    const text = line.trim();
    const heading = text.match(/^(?:#{1,6}\s+)?(?:owner\s+)?(?:constraints?|restrictions?|\u041e\u0433\u0440\u0430\u043d\u0438\u0447\u0435\u043d\u0438\u044f|\u9650\u5236)(?:\s*[:\uff1a]\s*(.*))?$/iu);
    if (heading) {
      if (heading[1]) rules.push(heading[1]);
      section = !heading[1];
      continue;
    }
    if (section && /^[-*]\s+\S/.test(text)) rules.push(text);
    else {
      section = false;
      if (/^(?:[-*]\s+)?(?:never\b|must\b|do not\b|only\b|no\s+(?:external|network|paid|production|deployment|push)\b)/i.test(text)) {
        rules.push(text);
      }
    }
  }
  return [...new Set(rules)];
};

const sourcePaths = (paths = []) => {
  if (!Array.isArray(paths) || paths.length > 24 || !paths.every((path) => typeof path === 'string' &&
    path.length <= 240 && path.split('/').every((part) => part.length > 0 && !part.includes('\\') && !part.includes(':') &&
      [...part].every((char) => char.codePointAt(0) >= 32) &&
      !['.', '..', '.git'].includes(part.toLowerCase())))) throw new Error('TASK_SOURCE_SCOPE_INVALID');
  if (paths.some(isCredentialPath)) throw new Error('TASK_SOURCE_SENSITIVE_PATH');
  return [...new Set(paths)];
};

export const planTaskContext = (task, wish) => {
  const quotes = task.OwnerQuotes === undefined ? [] : task.OwnerQuotes;
  if (!Array.isArray(quotes) || quotes.length > 24 || !quotes.every((quote) =>
    typeof quote === 'string' && quote.trim() === quote && quote.length >= 3 && wish.includes(quote))) {
    throw new Error('TASK_OWNER_CONSTRAINT_MISMATCH');
  }
  return { SourcePaths: sourcePaths(task.SourcePaths), OwnerConstraints: [...new Set([...ownerConstraints(wish), ...quotes])] };
};

const pinnedSources = async (worktree, revision, paths) => {
  if (!paths.length) return [];
  const { stdout } = await exec('git', ['--literal-pathspecs', 'ls-tree', '-z', revision, '--', ...paths],
    { cwd: worktree, windowsHide: true, timeout: 5000 });
  const entries = new Map(stdout.split('\0').filter(Boolean).map((line) => {
    const [meta, path] = line.split('\t');
    const [mode, type, object] = meta.split(' ');
    return [path, { mode, type, object }];
  }));
  return paths.map((path) => {
    const entry = entries.get(path);
    if (!entry || entry.type !== 'blob' || entry.mode === '120000' || !sha.test(entry.object)) {
      throw new Error(`TASK_SOURCE_UNAVAILABLE: ${path}`);
    }
    return { Path: path, Blob: entry.object };
  });
};

const bounded = (body, memory, limit) => {
  const required = (memory ?? []).filter((item) => item.Classification === 'OWNER_DIRECTIVE' && item.Category === 'CONSTRAINT');
  const result = { ...body, ProjectMemory: [...required] };
  const requiredBytes = bytes(result);
  if (requiredBytes > limit) throw new Error('REQUIRED_MISSION_CONTEXT_EXCEEDS_BUDGET');
  let optionalBytes = 0;
  for (const item of memory ?? []) {
    if (required.includes(item)) continue;
    const cost = 1 + bytes(item);
    if (optionalBytes + cost > 12 * 1024 || requiredBytes + optionalBytes + cost > limit) continue;
    result.ProjectMemory.push(item);
    optionalBytes += cost;
  }
  return result;
};

export const workerContext = async ({ projectID, missionID, executionID, task, tree, revision, commitment, retrieve }) => {
  if (!sha.test(revision ?? '')) throw new Error('TASK_BASE_COMMIT_UNAVAILABLE');
  const paths = sourcePaths(task.SourcePaths);
  const objective = task.Description || task.Title;
  const [sources, memory] = await Promise.all([
    pinnedSources(tree.path, revision, paths),
    retrieve({ query: `${task.Title}\n${objective}`, paths })
  ]);
  return bounded({
    Authority: commitment?.Authority ?? { Issuer: 'OWNER' },
    CommitmentID: commitment?.CommitmentID ?? null,
    MissionID: missionID, TaskID: task.TaskID, ExecutionID: executionID, Attempt: (task.Attempt ?? 0) + 1,
    ProjectID: projectID, Objective: objective, BaseCommit: revision, Worktree: tree.path,
    Dependencies: task.Dependencies, AllowedCapabilities: commitment?.Capabilities ?? ['read', 'edit', 'test'],
    ExecutionConstraints: commitment?.Constraints ?? ['FORBID:integrate', 'FORBID:publish', 'FORBID:deploy', 'FORBID:credentials'],
    OwnerConstraints: task.OwnerConstraints ?? [],
    ExcludedPaths: task.ExcludedPaths ?? [],
    Acceptance: task.Acceptance,
    Sources: sources,
    Resume: task.ResumePromptScoped ? task.ResumePrompt : undefined
  }, memory, workerBytes);
};

export const supervisorPlanContext = (ownerGoal, projectID, memory) =>
  bounded({ OwnerGoal: ownerGoal, ProjectID: projectID }, memory, reviewBytes);

export const supervisorReviewContext = (state, memory = []) => {
  const shared = ownerConstraints(state.Wish);
  return bounded({
    OwnerGoal: state.Wish,
    ProjectID: state.ProjectID,
    MissionID: state.MissionID,
    OwnerConstraints: shared,
    Progress: { Status: state.Status, Completed: state.Tasks.filter((task) => task.Status === 'SUCCESS').length,
      Total: state.Tasks.length },
    DecisionCount: (state.ControlUpdates ?? []).length,
    RecentDecisions: (state.ControlUpdates ?? []).slice(-20).map(({ UpdateID, Type, Decision, TaskID, Reason }) =>
      ({ UpdateID, Type, Decision, TaskID, Reason })),
    TaskGraph: state.Tasks.map((task) => ({
      TaskID: task.TaskID, ParentTaskID: task.ParentTaskID, Dependencies: task.Dependencies,
      Kind: task.Kind, Status: task.Status, Priority: task.Priority,
      OwnerConstraints: task.OwnerConstraints?.filter((rule) => !shared.includes(rule)),
      Sources: task.SourcePaths, ExcludedPaths: task.ExcludedPaths,
      Verification: task.Verification,
      EvidenceState: task.VerifiedEvidence ? 'VERIFIED' : task.Verification ? 'OBSERVED' : 'UNAVAILABLE',
      Risk: task.VerifiedEvidence ? task.VerifiedEvidence.AcceptedFingerprint ? undefined :
        'ACCEPTED_WORKTREE_SEAL_UNAVAILABLE' : 'INDEPENDENT_EVIDENCE_UNAVAILABLE',
      Evidence: task.VerifiedEvidence,
      Trace: { TaskID: task.TaskID, ExecutionID: task.ExecutionID, LogPath: task.LogPath },
      GitWorktree: task.GitWorktree,
      ResultArtifacts: task.ResultArtifacts,
      RecoveryRequired: Boolean(task.GitRecoveryRequired || task.ProcessOutcome?.RecoveryRequired)
    }))
  }, memory, reviewBytes);
};
