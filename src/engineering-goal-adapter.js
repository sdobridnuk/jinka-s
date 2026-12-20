// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { activeCheckMs } from './subscription-refresh.js';
import { addAbortListener } from 'node:events';
import { checkGoalResources, goalSubscriptionAdmission, priorGoalReservationSettled, withGoalReservation } from './goal-resource-accounting.js';
import { providerNeutralCheckpoint, verifyNeutralResume } from './provider-neutral-goal-checkpoint.js';
import { boundedSubscriptionOperation, watchGoalSubscriptionTurn } from './goal-subscription-turn.js';
import { codexWorkerAdmission } from './codex-worker-admission.js';

const identity = /^[A-Za-z0-9._:-]{1,128}$/;
const accepted = new Set(['PASS', 'SUCCESS']);
const required = (response, reason) => {
  if (!accepted.has(response?.Status)) throw new Error(reason);
  return response;
};

export async function executeGoalAdapter(options) {
  const timeout = options.bounds?.TimeoutMs;
  if ((options.profile?.Runtime !== 'Local' && !options.executionOnly) || !Number.isSafeInteger(timeout) || timeout <= 0) {
    return executeBoundGoalAdapter(options);
  }
  const deadline = new AbortController();
  const remaining = options.executionDeadline === undefined ? timeout : options.executionDeadline - (options.now ?? Date.now)();
  if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new Error('GOAL_EXECUTION_DEADLINE');
  const timer = setTimeout(() => deadline.abort(new Error(options.executionOnly ? 'GOAL_EXECUTION_DEADLINE' : 'GOAL_LOCAL_EXECUTION_DEADLINE')),
    Math.min(remaining, 2 ** 31 - 1));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const withinDeadline = async operation => {
    signal.throwIfAborted();
    let listener;
    const stopped = new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    try {
      const result = await Promise.race([Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operation();
      }), stopped]);
      signal.throwIfAborted();
      return result;
    } finally { listener[Symbol.dispose](); }
  };
  try { return await executeBoundGoalAdapter({ ...options, signal, withinDeadline }); }
  finally { clearTimeout(timer); }
}

async function executeBoundGoalAdapter({
  adapter, mode, action = 'startExecution', goal, missionID, taskID, role, profile, ledger, bounds, readSubscription, readLiveBound,
  signal, checkpoint, gitState, sessionID, bootstrap, qualification, executionOnly = false, allowSynthetic = false, verify, persistObservation, workerBinding, inspectWorker, now = Date.now,
  withinDeadline = operation => operation()
}) {
  if (!goal?.Lease || goal.Lease.AdapterID !== adapter.ID || goal.Lease.Mode !== mode || goal.Lease.Stage !== goal.Stage ||
      goal.Lease.TaskID != null && goal.Lease.TaskID !== taskID ||
      !identity.test(missionID ?? '') || !identity.test(taskID ?? '') || typeof verify !== 'function' ||
      !['startExecution', 'continueExecution', 'resumeExecution'].includes(action) ||
      adapter.Provenance === 'SYNTHETIC_QUALIFICATION' && !allowSynthetic ||
      adapter.Provenance === 'DETERMINISTIC_RUNTIME' && (mode !== 'DETERMINISTIC' || profile.Runtime !== 'Local') ||
      adapter.Provenance === 'SERVER_RUNTIME' && profile.Runtime !== 'CodexCLI') throw new Error('GOAL_ADAPTER_SCOPE_DENIED');
  required(adapter.requireMode(mode), 'GOAL_ADAPTER_CAPABILITY_UNQUALIFIED');
  const remainingMs = Date.parse(goal.Deadline) - now();
  const checkLeaseExpiry = () => {
    if (goal.Lease.AdmissionExpiresAt != null &&
        (!goal.Lease.DispatchAuthorizedAt || goal.Lease.AdmissionExpiresAt <= now())) {
      throw new Error('GOAL_EXECUTION_ADMISSION_EXPIRED');
    }
  };
  checkLeaseExpiry();
  if (goal.Lease.AdmissionExpiresAt != null && typeof persistObservation !== 'function') {
    throw new Error('GOAL_DURABLE_OBSERVATION_HOOK_REQUIRED');
  }
  const subscription = profile.Runtime === 'CodexCLI';
  const verifyWorker = subscription && (workerBinding != null || adapter.Provenance === 'SERVER_RUNTIME' && ['WORKER', 'TEST_ENGINEER'].includes(role)) ?
    codexWorkerAdmission({ goal, missionID, taskID, binding: workerBinding, inspectWorker, now }) : null;
  const measureSubscription = subscription && !executionOnly;
  if (measureSubscription && typeof readSubscription !== 'function') throw new Error('GOAL_SUBSCRIPTION_MEASUREMENT_REQUIRED');
  const confirmSubscription = (readSignal, timeoutMs = bounds?.TimeoutMs) => goalSubscriptionAdmission({
    ledger, goal, missionID, timeoutMs, readLiveBound, qualification, signal: readSignal ?? signal, bootstrap: bootstrap && { ...bootstrap, Role: role, ProfileID: profile.ProfileID,
      TaskID: taskID, Provenance: adapter.Provenance === 'SYNTHETIC_QUALIFICATION' ? 'SYNTHETIC_QUALIFICATION' : 'PROVIDER_OBSERVATION' },
    readSubscription: () => readSubscription({ signal: readSignal ?? signal }), now
  });
  const quotaAdmission = measureSubscription ? await confirmSubscription() : null;
  required(checkGoalResources({ profile, bounds, remainingMs, quotaAdmission, executionOnly,
    requiresNetwork: profile.Runtime !== 'Local' }), 'GOAL_ADAPTER_RESOURCE_HOLD');
  const approval = gitState?.ResumeApproval;
  const state = checkpoint ? verifyNeutralResume(checkpoint, {
    goalID: goal.GoalID, gitHead: gitState?.Head, worktreeStateSHA256: gitState?.StateSHA256,
    allowed: approval != null && approval.GoalID === goal.GoalID && approval.CheckpointSHA256 === checkpoint.SHA256 &&
      approval.ExecutionID === goal.Lease.ExecutionID && approval.AdapterID === adapter.ID && approval.Mode === mode
  }) : null;
  if (action !== 'startExecution' && !state) throw new Error('GOAL_ADAPTER_CHECKPOINT_REQUIRED');
  if (state) {
    if (goal.ContextCheckpoint?.SHA256 !== checkpoint.SHA256 || goal.LastCheckpoint?.SHA256 !== checkpoint.SHA256 ||
        goal.LastCheckpoint.ExecutionID !== state.ExecutionID || state.ExecutionID === goal.Lease.ExecutionID ||
        !goal.CompletedExecutions?.includes(state.ExecutionID)) throw new Error('GOAL_ADAPTER_CHECKPOINT_SCOPE');
    if (!priorGoalReservationSettled(ledger, goal, state)) throw new Error('GOAL_ADAPTER_PRIOR_SETTLEMENT_UNVERIFIED');
  }
  const priorSession = goal.LastCheckpoint?.AgentSession;
  if ((action === 'continueExecution' && sessionID == null) ||
      sessionID != null && (action === 'startExecution' || !identity.test(sessionID) || priorSession?.AdapterID !== adapter.ID ||
        priorSession.Mode !== mode || priorSession.SessionID !== sessionID || !goal.AgentSessions?.some(session =>
          session.AdapterID === adapter.ID && session.Mode === mode && session.SessionID === sessionID))) {
    throw new Error('GOAL_ADAPTER_SESSION_SCOPE');
  }
  signal?.throwIfAborted();
  const request = Object.freeze({ GoalID: goal.GoalID, MissionID: missionID, TaskID: taskID,
    ExecutionID: goal.Lease.ExecutionID, Stage: goal.Stage, ModelID: profile.ModelID,
    ReasoningEffort: profile.ReasoningEffort ?? null, Deadline: goal.Deadline, Mode: mode, Checkpoint: state });
  required(await withinDeadline(() => adapter.call('validateConfiguration', request, { signal })), 'GOAL_ADAPTER_CONFIGURATION_UNQUALIFIED');
  required(await withinDeadline(() => adapter.call('checkAvailability', request, { signal })), 'GOAL_ADAPTER_PROVIDER_UNAVAILABLE');
  if (now() >= Date.parse(goal.Deadline)) throw new Error('GOAL_DEADLINE_ELAPSED');
  signal?.throwIfAborted();
  return withGoalReservation({ ledger, profile, goal, missionID, taskID, role, confirmSubscription, quotaAdmission, executionOnly,
    signal, checkLeaseExpiry, beforeDispatch: verifyWorker && (() => verifyWorker(signal)),
    beforeSettlement: persistObservation }, async (reservation, boundWorker) => {
    const context = { signal, reservation, ...(boundWorker && { worker: boundWorker }) };
    const createSession = async createSignal => {
      const sessionSignal = createSignal && signal && createSignal !== signal ?
        AbortSignal.any([createSignal, signal]) : createSignal;
      if (verifyWorker) await verifyWorker(sessionSignal);
      return adapter.call('createSession', request, { ...context, signal: sessionSignal });
    };
    const activeSessionID = sessionID ?? required(subscription ?
      await boundedSubscriptionOperation(createSession, Math.min(5_000, bounds.TimeoutMs), 'GOAL_SUBSCRIPTION_SESSION_TIMEOUT') :
      await withinDeadline(() => createSession(signal)), 'GOAL_ADAPTER_SESSION_UNVERIFIED').SessionID;
    if (!identity.test(activeSessionID ?? '')) throw new Error('GOAL_ADAPTER_SESSION_ID_INVALID');
    const execution = { ...request, SessionID: activeSessionID };
    const finishExecution = async () => {
      const closeSession = closeSignal => adapter.call('closeSession', execution, { ...context, signal: closeSignal });
      const closed = subscription ?
        await boundedSubscriptionOperation(closeSession, 5_000, 'GOAL_SUBSCRIPTION_CLOSE_TIMEOUT') :
        await withinDeadline(() => closeSession(signal));
      required(closed, 'GOAL_ADAPTER_SESSION_CLOSE_UNVERIFIED');
    };
    try {
      const turnTimeout = Math.min(bounds.TimeoutMs, Date.parse(goal.Deadline) - now(), 2 ** 31 - 1);
      if (turnTimeout <= 0) throw new Error('GOAL_DEADLINE_ELAPSED');
      const turnEnd = now() + turnTimeout;
      const response = measureSubscription ? await watchGoalSubscriptionTurn({
        signal, timeoutMs: turnTimeout, pollMs: activeCheckMs,
        checkQuota: readSignal => confirmSubscription(readSignal, Math.max(1, turnEnd - now())),
        checkWorker: verifyWorker && (workerSignal => verifyWorker(workerSignal, { forDispatch: false })),
        run: async (turnSignal, quotaChanged) => {
          if (verifyWorker) await verifyWorker(turnSignal);
          const refreshed = await confirmSubscription(turnSignal, Math.max(1, turnEnd - now()));
          if (refreshed.CommitmentAt !== quotaAdmission.CommitmentAt) throw new Error('GOAL_SUBSCRIPTION_COMMITMENT_CHANGED');
          checkLeaseExpiry();
          turnSignal.throwIfAborted();
          return adapter.call(action, execution, { ...context, signal: turnSignal, quotaChanged });
        },
        interrupt: (Reason, interruptSignal) => adapter.call('interruptExecution',
          { ...execution, Reason, StopAtSafeBoundary: true }, { ...context, signal: interruptSignal })
      }) : await withinDeadline(async () => {
        if (verifyWorker) await verifyWorker(signal);
        checkLeaseExpiry();
        signal?.throwIfAborted();
        return adapter.call(action, execution, context);
      });
      const result = required(response,
        'GOAL_ADAPTER_EXECUTION_OUTCOME_UNCERTAIN');
      if (result.ExecutionID !== request.ExecutionID) throw new Error('GOAL_ADAPTER_EXECUTION_ID_MISMATCH');
      if ((adapter.Provenance === 'SERVER_RUNTIME' || workerBinding) && result.ModelID !== request.ModelID) {
        throw new Error('GOAL_ADAPTER_MODEL_ID_UNVERIFIED');
      }
      const evidence = required(await withinDeadline(() => adapter.call('collectEvidence', { ...request, Result: result }, context)),
        'GOAL_ADAPTER_EVIDENCE_UNAVAILABLE');
      const receipt = required(await withinDeadline(() => verify({ request, result, evidence, reservation, signal })), 'GOAL_ADAPTER_VERIFICATION_FAILED');
      const checkpoint = receipt.Observation?.ContextCheckpoint;
      const neutral = providerNeutralCheckpoint(checkpoint?.State);
      if (neutral.SHA256 !== checkpoint.SHA256 || neutral.SHA256 !== receipt.Observation.CheckpointSHA256 ||
          neutral.State.GoalID !== request.GoalID || neutral.State.ExecutionID !== request.ExecutionID ||
          neutral.State.MissionID !== missionID || neutral.State.TaskID !== taskID ||
          neutral.State.BudgetReservationID !== reservation.RequestID) throw new Error('GOAL_ADAPTER_CHECKPOINT_SCOPE');
      const usage = await withinDeadline(() => adapter.call('getUsage', request, context));
      if (usage?.Status !== 'PASS' && usage?.Status !== 'UNSUPPORTED') throw new Error('GOAL_ADAPTER_USAGE_UNCERTAIN');
      const observed = { ...receipt.Observation, AgentSession: { AdapterID: adapter.ID, Mode: mode, SessionID: activeSessionID } };
      return { Receipt: receipt, Observation: observed, Usage: usage.Status === 'PASS' ? usage.Tokens : null,
        RuntimeModel: result.ModelID ?? null, AdapterID: adapter.ID, Mode: mode, SessionID: activeSessionID,
        Provenance: adapter.Provenance, finishExecution };
    } catch (error) {
      await finishExecution().catch(() => {});
      throw error;
    }
  });
}
