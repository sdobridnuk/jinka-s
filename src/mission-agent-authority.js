// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { randomBytes } from 'node:crypto';
import { authorize } from './agent-commitment.js';

export const workerControlPolicyVersion = 1;
export const workerSignalTypes = Object.freeze(['PROGRESS', 'FINDING', 'BLOCKER']);
const common = ['missionID', 'projectID', 'policyVersion'];
const fields = {
  mission_signal: [...common, 'messageID', 'taskID', 'text', 'action', 'type'],
  mission_update: [...common, 'updateID', 'type', 'change'],
  mission_query: common
};
const grants = new WeakMap();

export const workerAuthority = () => {
  const active = new Map();
  return Object.freeze({
    issue: ({ identity, missionID, projectID, taskID, executionID, attempt, workerSlot, signal }) => {
      signal.throwIfAborted();
      const token = randomBytes(32).toString('hex');
      const actor = Object.freeze({ Role: 'WORKER', Identity: identity, MissionID: missionID,
        ProjectID: projectID, TaskID: taskID, ExecutionID: executionID, Attempt: attempt, WorkerSlot: workerSlot, PolicyVersion: workerControlPolicyVersion });
      const revoke = () => {
        signal.removeEventListener('abort', revoke);
        active.delete(token);
        grants.delete(actor);
      };
      active.set(token, actor);
      grants.set(actor, signal);
      signal.addEventListener('abort', revoke, { once: true });
      return { token, revoke };
    },
    authenticate: (token) => typeof token === 'string' && active.get(token) || null
  });
};

export const authorizeWorkerCommand = (actor, method, params) => {
  if (!grants.has(actor) || !Object.hasOwn(fields, method)) throw new Error('WORKER_COMMAND_DENIED');
  if (!params || typeof params !== 'object' || Array.isArray(params) ||
    !Object.keys(params).every((key) => fields[method].includes(key))) throw new Error('WORKER_COMMAND_FIELDS_DENIED');
  if (params.policyVersion !== actor.PolicyVersion) throw new Error('WORKER_POLICY_VERSION_STALE');
  if (params.projectID !== actor.ProjectID || params.missionID !== actor.MissionID) throw new Error('WORKER_SCOPE_DENIED');
  if (method === 'mission_signal' && ((params.action ?? 'send') !== 'send' ||
    !workerSignalTypes.includes(params.type))) throw new Error('WORKER_SIGNAL_TYPE_DENIED');
  if (method === 'mission_update' && (typeof params.type !== 'string' || !/^[A-Z_]{1,48}$/.test(params.type) ||
    !params.change || typeof params.change !== 'object' || Array.isArray(params.change) ||
    [...common, 'type', 'updateID'].some((field) => Object.hasOwn(params.change, field)))) {
    throw new Error('WORKER_COMMAND_FIELDS_DENIED');
  }
};

export const activeWorker = (actor, state) => {
  const signal = grants.get(actor);
  return Boolean(signal && !signal.aborted && state.MissionID === actor.MissionID && state.ProjectID === actor.ProjectID &&
    state.Status === 'RUNNING' && state.Tasks.some((task) => task.Status === 'RUNNING' && task.TaskID === actor.TaskID &&
      task.ExecutionID === actor.ExecutionID && task.Attempt === actor.Attempt &&
      task.WorkerID === actor.WorkerSlot));
};

export const commandAuthorization = (actor, projectID) => ({
  ProjectID: projectID,
  Role: actor.Role,
  ...(actor.Role === 'WORKER' ? { TaskID: actor.TaskID, ExecutionID: actor.ExecutionID,
    Attempt: actor.Attempt, PolicyVersion: actor.PolicyVersion } : {})
});

export const TOOL_CAPABILITIES = Object.freeze({
  read_file: 'read', list_files: 'read', write_file: 'edit', run_command: 'test', run_test: 'test', review: 'review',
  integrate: 'integrate', publish: 'publish', deploy: 'deploy', git_push: 'publish', read_credentials: 'credentials',
  recover: 'recover'
});

export const authorizeTool = (actor, tool, scope = {}) => {
  if (tool === 'git_force_push' || tool === 'git_push_force') {
    return { Allowed: false, Reason: 'FORCE_PUSH_REQUIRES_OWNER_AUTHORIZATION', Tool: tool,
      EffectiveCapabilities: [] };
  }
  const capability = Object.hasOwn(TOOL_CAPABILITIES, tool) ? TOOL_CAPABILITIES[tool] : null;
  if (!capability) return { Allowed: false, Reason: 'UNKNOWN_TOOL', Tool: tool, EffectiveCapabilities: [] };
  if (capability === 'edit' && actor?.Role === 'WORKER' &&
    (typeof scope.Worktree !== 'string' || scope.Worktree !== actor.Worktree)) {
    return { Allowed: false, Reason: 'WORKTREE_SCOPE_REQUIRED', Tool: tool, Capability: capability,
      EffectiveCapabilities: [] };
  }
  return { ...authorize(actor, capability, scope), Tool: tool, Capability: capability };
};

export const inspectShellCommand = (line) => {
  if (typeof line !== 'string' || !line.trim()) return { Allowed: false, Reason: 'EMPTY_COMMAND' };
  const rules = [
    [/\bgit\s+push\b[^\r\n]*(?:--force(?:-with-lease)?|-f)\b/iu, 'FORCE_PUSH_REQUIRES_OWNER_AUTHORIZATION'],
    [/\bgit\s+push\b/iu, 'PUBLISH_REQUIRES_CONTROLLER_PATH'],
    [/\bgit\s+(?:reset\s+--hard|clean\b[^\r\n]*-[^\r\n]*f|checkout\s+--|restore\s+--)/iu, 'DESTRUCTIVE_GIT_DENIED'],
    [/\b(?:npm\s+publish|gh\s+release|gh\s+pr\s+create)\b/iu, 'PUBLISH_REQUIRES_CONTROLLER_PATH'],
    [/\b(?:kubectl|helm|terraform|pulumi|ssh|scp|sftp)\b|\bdeploy(?:ment)?\b/iu, 'DEPLOY_REQUIRES_CONTROLLER_PATH'],
    [/\b(?:cmdkey|secret-tool|vault|printenv)\b|\bsecurity\.exe\s+find-generic-password\b/iu, 'CREDENTIAL_EXPOSURE_DENIED'],
    [/\brm\b[^\r\n]*-[^\r\n]*r|\bRemove-Item\b|\bdel\s+\/|\bdiskpart\b/iu, 'DESTRUCTIVE_COMMAND_DENIED']
  ];
  const matched = rules.find(([pattern]) => pattern.test(line));
  return matched ? { Allowed: false, Reason: matched[1] } : { Allowed: true, Reason: 'AUTHORIZED' };
};

export const authorizeShellCommand = (actor, line, scope = {}) => {
  const authority = authorizeTool(actor, 'run_command', scope);
  if (!authority.Allowed) return authority;
  const inspected = inspectShellCommand(line);
  return inspected.Allowed ? authority : { ...inspected, Tool: 'run_command', Capability: 'test' };
};
