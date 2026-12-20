// SPDX-License-Identifier: MIT

export const interruptedCaptureMs = 6000;
const cleanupReserveMs = 15000;

export function executionWorkerDeadline(goal, grant, platform = process.platform) {
  if (platform !== 'linux' || grant.Kind !== 'V3_CODEX_EXECUTION' || grant.Role !== 'WORKER' ||
      goal.Stage !== 'RUNNING') return null;
  if (grant.GoalID !== goal.GoalID || grant.Stage !== goal.Stage ||
      !Number.isSafeInteger(grant.Bounds?.TimeoutMs) || grant.Bounds.TimeoutMs <= 0) {
    throw new Error('CODEX_WORKER_DEADLINE_UNVERIFIED');
  }
  const started = Date.parse(goal.Lease?.DispatchAuthorizedAt);
  const hardEnd = Math.min(started + grant.Bounds.TimeoutMs + cleanupReserveMs,
    grant.ExpiresAt, grant.CycleExpiresAt, Date.parse(goal.Deadline));
  if (!Number.isSafeInteger(hardEnd) || hardEnd <= started + cleanupReserveMs) {
    throw new Error('CODEX_WORKER_DEADLINE_UNVERIFIED');
  }
  return { turnEnd: hardEnd - cleanupReserveMs, hardEnd };
}
