// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { missionScheduler } from './mission-scheduler.js';

const configuration = Object.freeze({ multiMission: { GlobalMaxWorkers: 1, GlobalMaxConcurrentMissions: 1, MissionMaxWorkers: 1 } });
const project = Object.freeze({ ProjectID: 'v3-engineering-goals', Enabled: true, MaxConcurrentMissions: 1, MaxWorkers: 1 });
const eligible = new Set(['READY', 'WAITING_DEPENDENCY', 'WAITING_PROVIDER', 'WAITING_QUOTA', 'WAITING_OWNER']);

export function engineeringGoalScheduler(registry, { admit, execute, scheduled = () => true, authorize = async () => true,
  now = Date.now, admissionTimeoutMs = 5000 }) {
  if (!Number.isSafeInteger(admissionTimeoutMs) || admissionTimeoutMs < 1 || admissionTimeoutMs > 30000) {
    throw new Error('GOAL_ADMISSION_TIMEOUT_INVALID');
  }
  const checkAdmission = async goal => {
    const request = new AbortController();
    const hold = Reason => ({ Allowed: false, State: 'WAITING_PROVIDER', Reason });
    try {
      return await Promise.race([
        Promise.resolve().then(() => admit(goal, { signal: request.signal })).catch(() => hold('GOAL_ADMISSION_UNAVAILABLE')),
        delay(admissionTimeoutMs, null, { signal: request.signal }).then(() => hold('GOAL_ADMISSION_TIMED_OUT'))
      ]);
    } finally { request.abort(); }
  };
  const running = new Map();
  let ticking;
  let recovering;
  let deliveringBacklog;
  let closing = false;
  const scheduler = missionScheduler(configuration, async ({ missionID }, { signal }) => {
    const { goal } = running.get(missionID);
    signal.throwIfAborted();
    const current = await registry.beginDispatch(goal.GoalID, missionID, goal.Lease.ClaimNonce);
    if (!current.Lease) return current;
    const remaining = Date.parse(current.Deadline) - now();
    if (remaining <= 0 || current.Lease.AdmissionExpiresAt <= now()) throw new Error('GOAL_EXECUTION_ADMISSION_EXPIRED');
    signal.throwIfAborted();
    const deadline = AbortSignal.timeout(Math.min(remaining, 2 ** 31 - 1));
    const stopped = AbortSignal.any([signal, deadline]);
    const observed = await execute(current, { signal: stopped,
      persistObservation: observation => registry.prepareObservation(current.GoalID, missionID, observation) });
    await registry.stageObservation(current.GoalID, missionID, observed);
    return registry.reconcile(current.GoalID, missionID, observed);
  }, undefined, { retainFinished: false });
  const drive = async () => {
    if (running.size) return [];
    await registry.recover({ stagedOnly: true });
    if (!deliveringBacklog) {
      deliveringBacklog = registry.reconcileBacklog()
        .catch(() => console.error(JSON.stringify({ GoalBacklog: 'RETRY', Reason: 'GOAL_BACKLOG_DELIVERY_FAILED' })))
        .finally(() => { deliveringBacklog = null; });
    }
    const result = [];
    let offset = 0;
    for (;;) {
      const { Items, Total } = await registry.list({ offset, limit: 50 });
      for (const goal of Items) {
        if (closing) return result;
        if (!eligible.has(goal.CurrentStatus) || goal.Lease) continue;
        // Stage authority is produced before the admission gate. This keeps
        // the first grant independent of Broker admission and avoids a
        // permanent READY/WAITING cycle when grant storage starts empty.
        const authorized = await authorize(goal).catch(error => {
          console.error(JSON.stringify({ StageAuthority: 'HOLD', GoalID: goal.GoalID,
            Reason: /^[A-Z0-9_]+$/.test(error?.message) ? error.message : 'STAGE_AUTHORITY_FAILED' }));
          return false;
        });
        if (!authorized || !scheduled(goal)) continue;
        const initial = await registry.claim(goal.GoalID, { Allowed: false, State: 'WAITING_PROVIDER',
          Reason: 'GOAL_ADMISSION_PENDING', Preliminary: true });
        if (initial.CurrentStatus === 'WAITING_DEPENDENCY' || initial.CurrentStatus === 'PAUSED' ||
            initial.CurrentStatus === 'BLOCKED' || initial.Lease || !eligible.has(initial.CurrentStatus)) {
          result.push(initial);
          continue;
        }
        if (closing) return result;
        const grant = await checkAdmission(initial);
        if (closing) return result;
        const decision = { ...grant, ClaimNonce: randomUUID(), ManagedDispatch: true, BasedOnRevision: initial.Revision };
        const admitted = await registry.claim(initial.GoalID, decision).catch(error => {
          if (!['GOAL_ADMISSION_INVALID', 'GOAL_ADAPTER_ASSIGNMENT_INVALID'].includes(error.message)) throw error;
          return registry.claim(initial.GoalID, { Allowed: false, State: 'WAITING_PROVIDER',
            Reason: 'GOAL_ADMISSION_INVALID', BasedOnRevision: initial.Revision });
        });
        result.push(admitted);
        if (!admitted.Lease || !decision?.Allowed || admitted.Lease.ClaimNonce !== decision.ClaimNonce) continue;
        const id = admitted.Lease.ExecutionID;
        running.set(id, { goal: admitted });
        try {
          if (closing) throw new Error('GOAL_CONTROLLER_SHUTDOWN');
          const outcome = await scheduler.submit(id, project, 1, { priority: 1 });
          result[result.length - 1] = outcome;
        } catch (error) {
          const current = await registry.show(admitted.GoalID);
          result[result.length - 1] = current.Lease?.ExecutionID === id ?
            await registry.fence(admitted.GoalID, id, error?.message) : current;
        } finally { running.delete(id); }
        if (result.at(-1).History.at(-1)?.Type === 'STOPPED_BEFORE_DISPATCH') continue;
        return result;
      }
      offset += Items.length;
      if (!Items.length || offset >= Total) return result;
    }
  };
  return Object.freeze({
    tick() {
      if (closing) return Promise.resolve([]);
      if (recovering) return recovering.then(() => []);
      if (!ticking) ticking = drive().finally(() => { ticking = null; });
      return ticking;
    },
    stop(goalID) {
      for (const [id, entry] of running) {
        if (entry.goal.GoalID === goalID) return scheduler.stop(id, 'GOAL_OWNER_STOP');
      }
      return false;
    },
    async shutdown() {
      closing = true;
      for (const id of running.keys()) scheduler.stop(id, 'GOAL_CONTROLLER_SHUTDOWN');
      await Promise.all([recovering, ticking]);
    },
    async recover() {
      if (closing || running.size || ticking) throw new Error('GOAL_RECOVERY_WHILE_SCHEDULING');
      if (!recovering) recovering = registry.recover().finally(() => { recovering = null; });
      return recovering;
    }
  });
}
