// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const authority = /(?:AUTHORITY_REQUIRED|PERMISSION_DENIED|UNAUTHORIZED|FORBIDDEN)/i;
const resource = /(?:RESOURCE_PRESSURE|BUDGET_|QUOTA|RATE_LIMIT|OUT_OF_MEMORY|DISK_FULL|ENOMEM|ENOSPC)/i;
const transient = /(?:TRANSIENT|TIMEOUT|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EBUSY|EPERM|EACCES|WORKER_EXIT_NONZERO|WORKER_EXECUTION_FAILED)/i;

export const classifyMissionFailure = (reason) => {
  const text = String(reason ?? 'UNRECOVERABLE');
  if (authority.test(text)) return Object.freeze({ Category: 'AUTHORITY_REQUIRED', Action: 'BLOCK', Reason: text });
  if (/\b(?:HTTP[ _]429|(?:PROVIDER_)?RATE[ _]LIMIT(?:ED)?|PROVIDER_CONCURRENCY_LIMIT|TOO MANY REQUESTS|SUBSCRIPTION[ _]QUOTA[ _]EXHAUSTED)\b/i.test(text))
    return Object.freeze({ Category: 'PROVIDER_LIMIT', Action: 'DEFER', Reason: text });
  if (resource.test(text)) return Object.freeze({ Category: 'RESOURCE_PRESSURE', Action: 'DEFER', Reason: text });
  if (transient.test(text)) return Object.freeze({ Category: 'TRANSIENT', Action: 'RETRY', Reason: text });
  return Object.freeze({ Category: 'UNRECOVERABLE', Action: 'FAILED', Reason: text });
};

export const failedDependencyIDs = (task, tasks) => {
  const terminalFailure = new Set(['FAILED', 'BLOCKED', 'STUCK', 'LOOP_DETECTED']);
  return (task.Dependencies ?? []).filter((id) => terminalFailure.has(
    tasks.find((candidate) => candidate.TaskID === id)?.Status));
};

export const independentWorkAvailable = (tasks) => tasks.some((task) => task.Kind !== 'integration' &&
  task.Status === 'PLANNED' && (task.Dependencies ?? []).every((id) =>
    tasks.find((candidate) => candidate.TaskID === id)?.Status === 'SUCCESS'));

export const missionRecoveryAction = (tasks) => independentWorkAvailable(tasks) ?
  Object.freeze({ Category: 'INDEPENDENT_WORK_AVAILABLE', Action: 'NEXT' }) :
  Object.freeze({ Category: 'NO_INDEPENDENT_WORK', Action: 'BLOCK' });
