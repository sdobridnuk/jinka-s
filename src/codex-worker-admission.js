// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { boundedSubscriptionOperation } from './goal-subscription-turn.js';

const digest = /^[a-f0-9]{64}$/;
const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
const invocation = /^(?!0{32}$)[a-f0-9]{32}$/;
const environment = /^[A-Za-z0-9][A-Za-z0-9-]{0,100}$/;
const workspace = /^file:\/\/\/workspace(?:\/[A-Za-z0-9_-]+)*$/;
const fields = ['ExecutionID', 'MissionID', 'TaskID', 'AdmissionSHA256', 'InvocationID', 'EnvironmentID', 'WorkspaceURI'];
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);

export function codexWorkerScope(binding) {
  if (!binding || !valid(binding.ExecutionID, identifier) || !valid(binding.MissionID, identifier) ||
      !valid(binding.TaskID, identifier) || !valid(binding.AdmissionSHA256, digest) ||
      !valid(binding.EnvironmentID, environment) ||
      !valid(binding.WorkspaceURI, workspace)) throw new Error('CODEX_WORKER_BINDING_REQUIRED');
  return Object.freeze(Object.fromEntries(fields.filter(key => key !== 'InvocationID').map(key => [key, binding[key]])));
}

export function codexWorkerBinding(binding) {
  const scope = codexWorkerScope(binding);
  if (!valid(binding.InvocationID, invocation)) throw new Error('CODEX_WORKER_BINDING_REQUIRED');
  return Object.freeze({ ...scope, InvocationID: binding.InvocationID });
}

export function codexWorkerAdmission({ goal, missionID, taskID, binding, inspectWorker, now = Date.now }) {
  const { Lease } = goal;
  if (typeof inspectWorker !== 'function' || !Lease?.DispatchAuthorizedAt ||
      !Number.isSafeInteger(Lease.AdmissionExpiresAt)) throw new Error('CODEX_WORKER_BINDING_REQUIRED');

  const expected = codexWorkerBinding(binding);
  if (expected.ExecutionID !== Lease.ExecutionID || expected.MissionID !== missionID || expected.TaskID !== taskID ||
      expected.AdmissionSHA256 !== Lease.AdmissionSHA256) throw new Error('CODEX_WORKER_BINDING_MISMATCH');

  const deadline = Date.parse(goal.Deadline);
  if (!Number.isFinite(deadline)) throw new Error('CODEX_WORKER_BINDING_REQUIRED');

  return async (signal, { forDispatch = true } = {}) => {
    signal?.throwIfAborted();
    const expires = forDispatch ? Math.min(deadline, Lease.AdmissionExpiresAt) : deadline;
    const started = now();
    if (started >= expires) throw new Error('CODEX_WORKER_LEASE_EXPIRED');
    const result = await boundedSubscriptionOperation(probeSignal => inspectWorker(expected, {
      signal: signal ? AbortSignal.any([signal, probeSignal]) : probeSignal
    }), Math.min(2_000, expires - started), 'CODEX_WORKER_PREFLIGHT_TIMEOUT');
    signal?.throwIfAborted();
    const checked = now();
    if (checked >= expires) throw new Error('CODEX_WORKER_LEASE_EXPIRED');
    if (result?.State !== 'READY' || !Number.isSafeInteger(result.ObservedAt) ||
        result.ObservedAt < started || result.ObservedAt > checked ||
        fields.some(key => result[key] !== expected[key])) throw new Error('CODEX_WORKER_PREFLIGHT_DENIED');
    return expected;
  };
}
