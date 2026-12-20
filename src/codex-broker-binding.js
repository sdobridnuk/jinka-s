// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { codexWorkerAdmission, codexWorkerBinding, codexWorkerScope } from './codex-worker-admission.js';

const scopeFields = ['GoalID', 'MissionID', 'TaskID', 'ExecutionID', 'AdmissionSHA256', 'BaseSHA',
  'InputSHA256', 'EnvironmentID', 'WorkspaceURI'];
const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

export function codexBrokerScope(scope) {
  if (!scope || !matches(scope.GoalID, identifier) || !matches(scope.BaseSHA, /^[a-f0-9]{40}$/) ||
      !matches(scope.InputSHA256, /^[a-f0-9]{64}$/)) throw new Error('CODEX_BROKER_SCOPE_DENIED');
  codexWorkerScope(scope);
  return Object.freeze(Object.fromEntries(scopeFields.map(key => [key, scope[key]])));
}

export function verifyCodexBrokerRequest(request, expected) {
  if (request?.Action !== 'inspect' || !request.Scope ||
      Object.keys(request).length !== 2 || Object.keys(request.Scope).length !== scopeFields.length ||
      scopeFields.some(key => request.Scope[key] !== expected[key])) throw new Error('CODEX_BROKER_SCOPE_DENIED');
}

export function codexBrokerWorkerInspector(scope, request) {
  const expected = codexBrokerScope(scope);
  return async (binding, { signal } = {}) => {
    const worker = codexWorkerBinding(binding);
    for (const key of Object.keys(worker).filter(key => key !== 'InvocationID')) {
      if (worker[key] !== expected[key]) throw new Error('CODEX_BROKER_SCOPE_DENIED');
    }
    const reply = await request({ Action: 'inspect', Scope: expected }, signal);
    if (reply?.State !== 'READY') return reply;
    verifyCodexBrokerRequest({ Action: 'inspect', Scope: reply.Scope }, expected);
    if (reply.InvocationID !== worker.InvocationID) throw new Error('CODEX_BROKER_INVOCATION_CHANGED');
    return { ...worker, State: 'READY', ObservedAt: reply.ObservedAt };
  };
}

// Construct the Connector observation from the admitted source and registry
// lease, never from an executor's self-reported READY flag.
export function attestedCodexWorker({ goal, grant, binding, attest, now = Date.now }) {
  const lease = goal?.Lease;
  if (!lease || grant?.GoalID !== goal.GoalID || typeof attest !== 'function' ||
      goal.ProjectID !== grant.ProjectID || !lease.DispatchAuthorizedAt ||
      (lease.TaskID != null && lease.TaskID !== grant.TaskID)) throw new Error('CODEX_BROKER_SCOPE_DENIED');
  const scope = codexBrokerScope({ ...grant, ExecutionID: lease.ExecutionID, AdmissionSHA256: lease.AdmissionSHA256 });
  const expected = codexWorkerBinding({ ...scope, InvocationID: binding?.InvocationID });
  const supplied = codexWorkerBinding(binding);
  if (Object.keys(expected).some(key => expected[key] !== supplied[key])) throw new Error('CODEX_BROKER_SCOPE_DENIED');
  const inspect = codexBrokerWorkerInspector(scope, attest);
  const check = codexWorkerAdmission({ goal, missionID: scope.MissionID, taskID: scope.TaskID,
    binding: expected, inspectWorker: inspect, now });
  return Object.freeze({ binding: expected, inspect, check });
}

// Controller watchdog, Connector and Broker preflight can inspect the same
// invocation concurrently. Serialize observations, never reuse a prior result.
export function queuedWorkerInspection(scope, inspect) {
  let tail = Promise.resolve();
  let pending = 0;
  return async (request, signal) => {
    verifyCodexBrokerRequest(request, scope);
    signal.throwIfAborted();
    if (pending >= 3) throw new Error('RC1_BROKER_CONCURRENCY_LIMIT');
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(1900)]);
    pending++;
    const next = tail.then(async () => {
      bounded.throwIfAborted();
      const result = await inspect(request, bounded);
      bounded.throwIfAborted();
      return result;
    }).finally(() => { pending--; });
    tail = next.catch(() => {});
    return next;
  };
}
