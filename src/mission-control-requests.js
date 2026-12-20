// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { activeWorker, commandAuthorization } from './mission-agent-authority.js';

export const localOwner = Object.freeze({ Identity: 'LOCAL_AUTHENTICATED_OWNER', Role: 'OWNER' });
const exec = promisify(execFile);
const fields = {
  PAUSE_REQUESTED: [],
  RESUME_REQUESTED: [],
  CHANGE_PRIORITY: ['priority', 'taskID'],
  UPDATE_TASK_SCOPE: ['taskID', 'excludePaths']
};
const activeStatuses = ['PLANNED', 'RUNNING', 'PAUSED'];
const pristine = (task) => task.Status === 'PLANNED' && !task.Attempt && !task.GitWorktree &&
  !task.ProcessOutcome?.RecoveryRequired;
const pathAllowed = (path) => typeof path === 'string' && path.length <= 300 &&
  path.split('/').every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && !['.', '..'].includes(part));

const apply = (state, request, access) => {
  const { projectID, type, priority, taskID, excludePaths } = request;
  if (access.actor !== localOwner) {
    if (!activeWorker(access.actor, state) || !access.projectEnabled) return 'OWNER_AUTHORITY_REQUIRED';
    if (type !== 'REPORT_BLOCKER') return 'WORKER_UPDATE_TYPE_DENIED';
    if (Object.keys(request).some((key) => !['updateID', 'projectID', 'type', 'taskID', 'blocked'].includes(key))) {
      return 'UPDATE_EXCEEDS_AUTHORITY';
    }
    if (taskID !== access.actor.TaskID) return 'WORKER_TASK_SCOPE_DENIED';
    if (typeof request.blocked !== 'boolean') return 'INVALID_WORKER_BLOCKER';
    const task = state.Tasks.find((entry) => entry.TaskID === taskID);
    task.WorkerBlocker = { Reported: request.blocked, Attempt: access.actor.Attempt, ExecutionID: access.actor.ExecutionID };
    return null;
  }
  if (!projectID || projectID !== state.ProjectID || !access.projectEnabled) return 'PROJECT_SCOPE_DENIED';
  if (!Object.hasOwn(fields, type)) return 'UNKNOWN_UPDATE';
  if (Object.keys(request).some((key) => !['updateID', 'projectID', 'type', ...fields[type]].includes(key))) {
    return 'UPDATE_EXCEEDS_AUTHORITY';
  }
  const control = state.Control ??= {};
  if (!activeStatuses.includes(state.Status)) return 'MISSION_NOT_UPDATABLE';
  if (type === 'PAUSE_REQUESTED') {
    if (control.PauseRequest || control.ExecutionBoundaryClosed || state.Status === 'PAUSED') return 'NO_OPEN_PAUSE_BOUNDARY';
    control.PauseRequest = request.updateID;
    return null;
  }
  if (type === 'RESUME_REQUESTED') {
    if (state.Status !== 'PAUSED' || !control.PauseRequest || control.ResumeRequest) return 'NO_CONTROLLED_PAUSE';
    if (!access.resumeAuthorized) return 'BUDGET_AUTHORIZATION_REQUIRED';
    if (access.unsettledBudget) return 'UNRECONCILED_BUDGET';
    if (state.Tasks.some((task) => task.Status !== 'SUCCESS' && !pristine(task))) return 'UNRECONCILED_TASK';
    control.ResumeRequest = request.updateID;
    return null;
  }
  const task = state.Tasks.find((entry) => entry.TaskID === taskID);
  if (taskID !== undefined && (!task || !pristine(task) || task.Kind === 'integration')) return 'TASK_BOUNDARY_CLOSED';
  if (type === 'CHANGE_PRIORITY') {
    if (!Number.isInteger(priority) || priority < -100 || priority > 100) return 'INVALID_PRIORITY';
    if (task) task.Priority = priority;
    else control.Priority = priority;
    return null;
  }
  if (!task || !Array.isArray(excludePaths) || !excludePaths.length || excludePaths.length > 100 ||
    !excludePaths.every(pathAllowed)) return 'INVALID_SCOPE_RESTRICTION';
  task.ExcludedPaths = [...new Set([...(task.ExcludedPaths ?? []), ...excludePaths])];
  return null;
};

const requestHash = (request) => createHash('sha256').update(JSON.stringify(
  Object.fromEntries(Object.entries(request).sort(([a], [b]) => a.localeCompare(b))))).digest('hex');

export const decideMissionUpdate = (state, request, access, at) => {
  const updates = state.ControlUpdates ??= [];
  const prior = updates.find((entry) => entry.UpdateID === request.updateID);
  const hash = requestHash(request);
  if (prior) {
    if (prior.RequestSHA256 !== hash || prior.SenderIdentity !== access.actor.Identity ||
      prior.AuthorizationScope.Role !== access.actor.Role ||
      prior.AuthorizationScope.ExecutionID !== access.actor.ExecutionID) throw new Error('UPDATE_ID_CONFLICT');
    return { decision: prior, existing: true };
  }
  const reason = apply(state, request, access);
  const decision = { UpdateID: request.updateID, MissionID: state.MissionID, Type: request.type,
    SenderIdentity: access.actor.Identity, AuthorizationScope: commandAuthorization(access.actor, request.projectID),
    Sequence: updates.length + 1, Version: 1, RequestSHA256: hash, DecidedAt: at,
    Decision: reason ? 'REJECTED' : 'ACCEPTED', Reason: reason,
    ApplicationState: reason ? null : request.type === 'PAUSE_REQUESTED' || request.type === 'RESUME_REQUESTED' ?
      'PENDING_BOUNDARY' : 'APPLIED',
    ...(reason ? {} : { TaskID: request.taskID, Priority: request.priority, ExcludedPaths: request.excludePaths, Blocked: request.blocked }) };
  updates.push(decision);
  return { decision, existing: false };
};

export const markMissionUpdateApplied = (state, id, at) => {
  const update = state.ControlUpdates.find((entry) => entry.UpdateID === id);
  update.ApplicationState = 'APPLIED';
  update.AppliedAt = at;
};

export const verifyTaskScope = async (task, base) => {
  if (!task.ExcludedPaths?.length) return true;
  const git = (args) => exec('git', args, { cwd: task.GitWorktree, windowsHide: true });
  const [tracked, staged, untracked] = await Promise.all([
    git(['diff', '--no-renames', '--name-only', '-z', base, '--']),
    git(['diff', '--cached', '--no-renames', '--name-only', '-z', base, '--']),
    git(['ls-files', '--others', '--exclude-standard', '-z'])
  ]);
  return ![tracked, staged, untracked].flatMap(({ stdout }) => stdout.toLowerCase().split('\0')).some((file) =>
    task.ExcludedPaths.some((entry) => file === entry.toLowerCase() || file.startsWith(`${entry.toLowerCase()}/`)));
};
