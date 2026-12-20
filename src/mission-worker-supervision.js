// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { classifyWorker } from './agent-commitment-ledger.js';
import { pidAlive } from './mission-process-registry.js';

const phaseLimits = Object.freeze({ AGENT: 60000, TEST: 180000 });
const processIdentity = (child) => {
  const record = child.processOutcome;
  const ProcessID = record?.ProcessID ?? (child.containment === 'job-object' ? null : child.pid);
  if (!Number.isInteger(ProcessID) || ProcessID < 1) return null;
  return { ProcessID, CreatedAt: record?.ProcessCreatedAt ?? null };
};

export const workerSupervision = ({ now = Date.now, alive = pidAlive, limits = {}, publish }) => {
  let process = null;
  let phase = null;
  let lastActivity;
  let lastOutput;
  let departed = false;
  let signal;
  let last;
  let writes = Promise.resolve();
  const check = () => {
    if (!process || !phase) return;
    const at = now();
    const timeout = limits[phase] ?? phaseLimits[phase];
    const identity = processIdentity(process);
    const running = !departed && (identity ? alive(identity.ProcessID) : phase === 'AGENT');
    const outcome = process.processOutcome;
    const exit = outcome?.ExitCode ?? process.exitCode;
    const unexpectedExit = Boolean(identity && departed && !signal?.aborted &&
      (process.signalCode || phase === 'AGENT' && Number.isInteger(exit) && exit !== 0));
    const fresh = at - lastActivity <= timeout;
    const inputs = { now: at, silenceMs: timeout, activityMs: timeout,
      heartbeat: running && (fresh || phase === 'TEST') ?
        { At: new Date(phase === 'TEST' ? at : lastActivity).toISOString() } : null,
      identity: identity?.CreatedAt ? identity : null,
      observation: { ...identity, Alive: running, Exited: unexpectedExit,
        ...(unexpectedExit && Number.isInteger(exit) ? { ExitCode: exit } : {}),
        LastOutputAt: lastOutput === null ? null : new Date(lastOutput).toISOString(), Busy: running && phase === 'TEST' } };
    let classification = classifyWorker(inputs);
    const cleanupUnverified = outcome?.RecoveryRequired && (departed || outcome.State === 'EXITED');
    if (cleanupUnverified) classification = { State: 'RECOVERY_REQUIRED', Reason: 'CLEANUP_UNVERIFIED' };
    else if (!departed && !fresh && classification.State === 'RECOVERY_REQUIRED' && running) {
      classification = { State: 'SUSPECT', Reason: 'NO_RECENT_ACTIVITY' };
    }
    if (departed && !unexpectedExit && !cleanupUnverified) return;
    const ownership = process.containment === 'job-object' ? {
      ExecutionID: process.executionID, JobID: process.jobID, ProcessID: outcome?.ProcessID ?? null,
      ProcessCreatedAt: outcome?.ProcessCreatedAt ?? null, HostProcessID: outcome?.HostProcessID ?? process.pid,
      HostCreatedAt: outcome?.HostCreatedAt ?? null, ParentProcessID: outcome?.ParentProcessID ?? null,
      ParentCreatedAt: outcome?.ParentCreatedAt ?? null
    } : null;
    const record = { ...classification, Phase: phase, ProcessID: identity?.ProcessID ?? null,
      Ownership: ownership, ProcessCreatedAt: identity?.CreatedAt ?? null, LastActivityAt: new Date(lastActivity).toISOString(),
      ObservedAt: new Date(at).toISOString() };
    if (record.State === last?.State && record.Phase === last?.Phase &&
      record.ProcessID === last?.ProcessID && record.ProcessCreatedAt === last?.ProcessCreatedAt &&
      record.Ownership?.ExecutionID === last?.Ownership?.ExecutionID &&
      at - Date.parse(last.ObservedAt) < Math.min(timeout, 5000)) return;
    last = record;
    writes = writes.catch(() => {}).then(() => publish(record));
    writes.catch(() => {});
  };
  return Object.freeze({
    watch: (child, nextPhase, observationSignal) => {
      signal = observationSignal;
      process = child;
      phase = nextPhase;
      lastActivity = now();
      lastOutput = null;
      departed = false;
      child.on('close', () => {
        if (process !== child) return;
        departed = true;
        check();
      });
      check();
    },
    activity: () => { lastOutput = now(); lastActivity = lastOutput; },
    check,
    flush: () => writes
  });
};
