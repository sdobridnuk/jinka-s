// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { admissionAgeMs, telemetryState, monitoredQuota } from './subscription-telemetry.js';
import { reserveWorkerExecution } from './mission-budget-ledger.js';
import { OWNER_RESERVE_WEEKLY_PERCENT } from './codex-pro-quota.js';
import { boundedQuotaForecast, quotaBurnRate, quotaForecast, quotaOutlook } from './codex-quota-forecast.js';

export const resourceKinds = Object.freeze(['SUBSCRIPTION_QUOTA', 'API_MONETARY_BUDGET', 'TOKEN_BUDGET',
  'LOCAL_COMPUTE', 'EXECUTION_TIME', 'DISK', 'NETWORK', 'CONCURRENCY']);

export function checkGoalResources({ profile, bounds, remainingMs, quotaAdmission, requiresNetwork, executionOnly = false }) {
  const local = profile?.Runtime === 'Local';
  const limits = [
    ['EXECUTION_TIME', Number.isSafeInteger(bounds?.TimeoutMs) && bounds.TimeoutMs > 0 && bounds.TimeoutMs <= remainingMs],
    ['CONCURRENCY', bounds?.MaxConcurrent === 1 && bounds?.MaxSubagents === 0],
    ['DISK', Number.isSafeInteger(bounds?.DiskBytes) && bounds.DiskBytes > 0 && bounds.DiskReserved === true],
    ['NETWORK', local ? requiresNetwork === false && bounds?.Network === 'PRIVATE' :
      requiresNetwork === true && (bounds?.Network === 'APPROVED_VPN_ONLY' ||
        executionOnly && profile?.ProfileBinding && bounds?.Network === 'HOST_OS')],
    ['API_MONETARY_BUDGET', bounds?.PaidAPIBudgetUSD === '0.00' && bounds?.PaidAPIFallback === false &&
      (local || profile?.Runtime === 'CodexCLI' && profile.BillingClass === 'cli_subscription' && profile.Provider === 'openai' ||
        executionOnly && profile?.Runtime === 'CodexCLI' && profile.Provider === 'profile_gateway' &&
        profile.BillingClass === 'external_model_execution' && profile.ProfileBinding)],
    ['LOCAL_COMPUTE', Number.isInteger(bounds?.CPUPercent) && bounds.CPUPercent > 0 &&
      Number.isSafeInteger(bounds?.MemoryBytes) && bounds.MemoryBytes > 0 && bounds.ContainmentQualified === true &&
      (bounds.NeedsAccelerator !== true || Number.isSafeInteger(bounds.VRAMBytes) && bounds.VRAMBytes > 0)],
    ['SUBSCRIPTION_QUOTA', executionOnly || local || quotaAdmission?.Allowed === true && quotaAdmission.PurchasedCredits === 'NONE' &&
      quotaAdmission.AutomaticReloadDisabled === true && quotaAdmission.AutomaticPaidResetDisabled === true &&
      quotaAdmission.ForecastRemaining > 25],
    ['TOKEN_BUDGET', executionOnly || local || bounds?.TokenUsageTelemetryQualified === true]
  ];
  const blocked = limits.filter(([, eligible]) => !eligible).map(([name]) => name);
  return blocked.length ? { Status: 'HOLD', Resources: blocked } : { Status: 'PASS' };
}

function matchingWorkerReservation(row, { goal, checkpoint, executionID }) {
  return row?.ResourceType === 'WORKER_RUN' && row.RequestID === 'worker:' + executionID && row.ExecutionID === executionID &&
    (row.GoalID === undefined || row.GoalID === goal.GoalID) &&
    row.ProjectID === goal.ProjectID && row.MissionID === checkpoint.MissionID && row.TaskID === checkpoint.TaskID;
}

function goalReservationMatches(ledger, { goal, checkpoint }, state) {
  const row = ledger.replay().get(checkpoint.BudgetReservationID);
  const billing = goal.Lease.Mode === 'DETERMINISTIC' ? 'LOCAL' :
    ledger.policy?.().ExecutionProtocols?.[row?.ProfileID] === 'responses' ? 'EXTERNAL_MODEL_EXECUTION' : 'CLI_SUBSCRIPTION';
  return row?.State === state && row.BillingClass === billing &&
    matchingWorkerReservation(row, { goal, checkpoint, executionID: goal.Lease.ExecutionID });
}

export const goalReservationSettled = (ledger, observation) => goalReservationMatches(ledger, observation, 'SETTLED');
export const goalReservationPending = (ledger, observation) => goalReservationMatches(ledger, observation, 'SENT');

export function priorGoalReservationSettled(ledger, goal, checkpoint) {
  const row = ledger.replay().get(checkpoint.BudgetReservationID);
  return row?.State === 'SETTLED' && (['LOCAL', 'CLI_SUBSCRIPTION'].includes(row.BillingClass) ||
    row.BillingClass === 'EXTERNAL_MODEL_EXECUTION' && ledger.policy().ExecutionProtocols?.[row.ProfileID] === 'responses') &&
    matchingWorkerReservation(row, { goal, checkpoint, executionID: checkpoint.ExecutionID });
}

function eligibleSubscriptionQuota(report, goal, measuredAt) {
  const quota = monitoredQuota(report, { now: measuredAt, priority: goal.Priority });
  if (measuredAt - report?.Raw?.ObservedAt > admissionAgeMs ||
      report?.Version != null && telemetryState(report, measuredAt).Admission !== 'CHECK_GOVERNOR' ||
      !quota.Allowed || report?.TransportHold || report?.PurchasedCredits !== 'NONE' ||
      report?.AutomaticReloadDisabled !== true || report?.AutomaticPaidResetDisabled !== true) {
    throw new Error('GOAL_SUBSCRIPTION_ACCOUNT_HOLD');
  }
  if (!quota.WindowContractSHA256 || !quota.EarliestResetAt) throw new Error('GOAL_SUBSCRIPTION_WINDOW_CONTRACT_UNVERIFIED');
  return quota;
}

function currentWeeklyHistory(report, quota) {
  const Timestamp = Date.parse(quota.LastSuccessfulMeasurement);
  const { ResetsAt: ResetAt, UsedPercent } = quota.Weekly;
  const history = (report.History ?? []).filter(row => row.QuotaWindow === 'WEEKLY' &&
    row.ResetAt === ResetAt && row.Timestamp <= Timestamp);
  return [...history, { Timestamp, ResetAt, QuotaWindow: 'WEEKLY', UsedPercent }];
}

export function goalQuotaDashboardForecast({ quota, telemetry, commitments, now = Date.now() }) {
  const pending = Array.isArray(commitments) ? commitments.filter(row => row.State === 'ACTIVE') : null;
  const active = pending?.map(row => ({
    ResetAt: row.ResetAt, RemainingCost: quota?.WindowContractSHA256 &&
      row.WindowContractSHA256 === quota.WindowContractSHA256 ? row.LiveBound ?
        row.LiveBound?.ReservedPoints : row.Bootstrap?.ProviderUpperPoints ?? row.Prediction?.P95Cost : null
  })) ?? null;
  const reserved = pending?.find(row => row.LiveBound)?.LiveBound?.ReservedPoints;
  return { ...quotaForecast({ quota, telemetry, now, active }),
    LiveReservedPoints: Number.isSafeInteger(reserved) && reserved > 0 && reserved <= 75 ? reserved : null,
    ActiveCommitmentCount: active?.length ?? null,
    CommitmentAccounting: active == null ? 'LEDGER_UNAVAILABLE' : active.length ? 'FULL_CYCLE_ESTIMATE_HELD' : 'NO_ACTIVE_COMMITMENTS' };
}

export async function commitGoalSubscriptionQuota({ ledger, goal, missionID, key, durationMs, expiresAt, signal, readSubscription, readLiveBound, qualification, now = Date.now }) {
  const live = qualification?.appliesBound?.(goal) === true;
  if (live && (goal.Lease || goal.Stage !== 'PLANNING' || typeof readLiveBound !== 'function')) {
    throw Error('GOAL_SUBSCRIPTION_LIVE_BOUND_HOLD');
  }
  const proof = live && await readLiveBound(signal);
  const report = await readSubscription();
  const measured = eligibleSubscriptionQuota(report, goal, now());
  await ledger.reconcileExpiredUnusedQuota({ ObservedAt: measured.LastSuccessfulMeasurement,
    ResetAt: measured.Weekly.ResetsAt, WindowContractSHA256: measured.WindowContractSHA256 });
  return ledger.commitQuota(missionID, rows => {
    const at = now();
    const quota = eligibleSubscriptionQuota(report, goal, at);
    const boundary = Math.min(Date.parse(goal.Deadline), Date.parse(quota.EarliestResetAt));
    signal?.throwIfAborted();
    const expires = expiresAt ?? at + durationMs;
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || !Number.isSafeInteger(expires) || expires <= at || expires > at + durationMs || !Number.isFinite(boundary) || expires >= boundary) {
      throw new Error('GOAL_SUBSCRIPTION_COMMITMENT_HOLD');
    }
    const cycles = rows.filter(row => row.State === 'RECONCILED' && row.Outcome)
      .map(row => ({ ...row.Outcome, MissionID: row.MissionID }));
    const executionPeriods = rows.filter(row => row.FinishedAt)
      .map(row => ({ From: Date.parse(row.At), To: Date.parse(row.FinishedAt) }));
    const tried = rows.map(row => Date.parse(row.At)).filter(Number.isFinite);
    const inputs = { quota, telemetry: currentWeeklyHistory(report, quota), key, cycles, executionPeriods,
      lastLaunchAt: tried.length ? Math.max(...tried) : undefined, durationHours: durationMs / 3_600_000, now: at };
    let forecast;
    if (live) {
      // A single, pre-enrolled empty ledger. No previous launch to pace or
      // historical sample to reuse. Any unresolved record blocks admission.
      if (rows.length || ledger.replay().size) throw Error('GOAL_SUBSCRIPTION_LIVE_BOUND_HOLD');
      const bound = qualification.bound({ goal, missionID, key, expires, proof, ledger, quota, report, at });
      forecast = boundedQuotaForecast(inputs, bound, proof.ManualWindow);
    } else forecast = quotaForecast(inputs);
    return { ...forecast, GoalID: goal.GoalID, ...(goal.RegistrationSHA256 && { RegistrationSHA256: goal.RegistrationSHA256 }),
      Key: key, ResetAt: quota.Weekly.ResetsAt,
      ShortTermResetAt: quota.ShortTerm?.ResetsAt ?? null, ShortTermStatus: quota.ShortTermStatus, WindowContractSHA256: quota.WindowContractSHA256,
      EarliestResetAt: quota.EarliestResetAt, ExpiresAt: new Date(expires).toISOString(),
      ReserveBefore: quota.Weekly.RemainingPercent };
  });
}

export async function goalSubscriptionAdmission({ ledger, goal, missionID, timeoutMs, readSubscription, bootstrap, readLiveBound, signal, qualification, now = Date.now }) {
  const live = qualification?.appliesBound?.(goal) === true;
  if (live && (bootstrap || typeof readLiveBound !== 'function')) throw Error('GOAL_SUBSCRIPTION_LIVE_BOUND_HOLD');
  const [report, commitments, proof] = await Promise.all([readSubscription(), ledger.quotaCommitments(),
    live && readLiveBound(signal)]);
  const measuredAt = now();
  const quota = eligibleSubscriptionQuota(report, goal, measuredAt);
  const active = commitments.filter(row => row.State === 'ACTIVE');
  const [commitment] = active;
  const deadline = Date.parse(goal.Deadline);
  const duration = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : Infinity;
  const bounded = commitment?.Bootstrap != null || bootstrap != null;
  if (live !== !!commitment?.LiveBound) throw Error('GOAL_SUBSCRIPTION_LIVE_BOUND_HOLD');
  if (live) {
    const bound = qualification.bound({ goal, missionID, key: commitment.Key, expires: Date.parse(commitment.ExpiresAt),
      proof, ledger, quota, report, at: measuredAt });
    if (bounded || commitments.length !== 1 || commitment.Fixture ||
        commitment.RegistrationSHA256 !== goal.RegistrationSHA256 ||
        commitment.LiveBound.ProofSHA256 !== bound.ProofSHA256 || commitment.LiveBound.ReservedPoints !== bound.ReservedPoints) {
      throw Error('GOAL_SUBSCRIPTION_LIVE_BOUND_HOLD');
    }
  }
  const cost = live ? commitment.LiveBound.ReservedPoints : bounded ? qualification?.bootstrapUpperBound?.({ commitment, authorization: bootstrap, goal, ledger, report, quota, measuredAt }) :
    commitment?.Prediction?.P95Cost;
  if (active.length !== 1 || commitment.MissionID !== missionID || commitment.Admission !== 'ALLOWED' ||
      commitment.GoalID !== goal.GoalID || commitment.ResetAt !== quota.Weekly.ResetsAt ||
      commitment.ShortTermResetAt !== (quota.ShortTerm?.ResetsAt ?? null) ||
      (!quota.ShortTerm && commitment.ShortTermStatus !== 'PRO_WEEKLY_ONLY') ||
      commitment.WindowContractSHA256 !== quota.WindowContractSHA256 || commitment.EarliestResetAt !== quota.EarliestResetAt ||
      !live && !bounded && (commitment.Prediction?.Confidence !== 'EMPIRICAL' ||
      !Number.isSafeInteger(commitment.Prediction.Samples) || commitment.Prediction.Samples < 20) ||
      ![commitment.ForecastRemaining, cost, commitment.ExpectedExternalUsage,
        commitment.SafetyMargin].every(Number.isFinite) || commitment.ForecastRemaining <= OWNER_RESERVE_WEEKLY_PERCENT ||
      cost < 1 || commitment.ExpectedExternalUsage < 0 || commitment.SafetyMargin < 2 ||
      !Number.isFinite(Date.parse(commitment.At)) || Date.parse(commitment.At) > measuredAt ||
      !Number.isFinite(deadline) || !Number.isFinite(Date.parse(commitment.ExpiresAt)) || measuredAt + duration >
        Math.min(deadline, Date.parse(commitment.ExpiresAt), Date.parse(quota.EarliestResetAt))) {
    throw new Error('GOAL_SUBSCRIPTION_COMMITMENT_HOLD');
  }
  const burn = quotaBurnRate(currentWeeklyHistory(report, quota), quota.Weekly.ResetsAt, measuredAt);
  const reset = quotaOutlook({ quota, telemetry: currentWeeklyHistory(report, quota), now: measuredAt })
    .AtReset.ConservativeRemainingPercent;
  const manual = live && proof.ManualWindow && Number.isFinite(reset);
  const ceiling = manual ? quota.Weekly.RemainingPercent : (reset ?? 0);
  const ForecastRemaining = Math.min(ceiling, quota.Weekly.RemainingPercent -
    Math.max(commitment.ExpectedExternalUsage, burn.Upper * duration / 3_600_000)) - cost -
    commitment.SafetyMargin - Number(burn.SuddenIncrease);
  if (burn.Upper == null || ForecastRemaining <= OWNER_RESERVE_WEEKLY_PERCENT) throw new Error('GOAL_SUBSCRIPTION_FORECAST_HOLD');
  return { Allowed: true, ForecastRemaining, PurchasedCredits: 'NONE', AutomaticReloadDisabled: true,
    AutomaticPaidResetDisabled: true, CommitmentAt: commitment.At };
}

export async function withGoalReservation({ ledger, profile, goal, missionID, taskID, role, confirmSubscription, quotaAdmission, executionOnly = false,
  signal, checkLeaseExpiry, beforeDispatch, beforeSettlement }, operation) {
  const executionID = goal.Lease?.ExecutionID;
  if (!executionID || !missionID || !['SUPERVISOR', 'WORKER', 'REVIEWER', 'TEST_ENGINEER'].includes(role)) {
    throw new Error('GOAL_RESOURCE_SCOPE_INVALID');
  }
  const subscription = !executionOnly && profile.Runtime === 'CodexCLI';
  const CommitmentAt = subscription ? quotaAdmission?.CommitmentAt : undefined;
  if (subscription && !CommitmentAt) throw new Error('GOAL_SUBSCRIPTION_COMMITMENT_HOLD');
  checkLeaseExpiry?.();
  const reservation = await reserveWorkerExecution(ledger, {
    MissionID: missionID, TaskID: taskID, ProjectID: goal.ProjectID, ExecutionID: executionID, profile,
    ...(subscription ? { GoalQuotaCommitmentAt: CommitmentAt } : {}),
    ...(executionOnly ? {GoalID:goal.GoalID} : {}),
    ...(executionOnly && profile.ProfileBinding ? { ProfileBinding:profile.ProfileBinding, BillingClass:profile.BillingClass.toUpperCase() } : {}),
    ExecutionRole: role === 'WORKER' || role === 'TEST_ENGINEER' ? 'WORKER' : 'SUPERVISOR',
    AgentID: role === 'WORKER' || role === 'TEST_ENGINEER' ? 'WORKER-1' : 'SUPERVISOR'
  });
  let dispatchEvidence;
  try {
    if (subscription && (await confirmSubscription()).CommitmentAt !== CommitmentAt) throw new Error('GOAL_SUBSCRIPTION_COMMITMENT_CHANGED');
    signal?.throwIfAborted();
    checkLeaseExpiry?.();
    if (beforeDispatch) dispatchEvidence = await beforeDispatch();
    signal?.throwIfAborted();
    checkLeaseExpiry?.();
  } catch (error) {
    await reservation.release();
    throw error;
  }
  await reservation.sent();
  try {
    signal?.throwIfAborted();
    checkLeaseExpiry?.();
    ledger.dispatch.authorize(reservation, { Provider: reservation.Provider, Model: reservation.RequestedModel,
      MissionID: missionID, ExecutionID: executionID, AttemptID: reservation.AttemptID, BillingClass: reservation.BillingClass });
    const result = await operation({ RequestID: reservation.RequestID, AttemptID: reservation.AttemptID }, dispatchEvidence);
    const { finishExecution, ...answer } = result ?? {};
    const usage = answer.Usage;
    try {
      if (!answer.Receipt || answer.CompletionUncertain) throw new Error('GOAL_ADAPTER_OUTCOME_UNCERTAIN');
      if (usage && Object.values(usage).some(value => !Number.isSafeInteger(value) || value < 0)) {
        throw new Error('GOAL_ADAPTER_USAGE_INVALID');
      }
      if (beforeSettlement) await beforeSettlement(answer.Observation);
    } catch (error) {
      if (finishExecution) await finishExecution().catch(() => {});
      throw error;
    }
    if (finishExecution) await finishExecution();
    await reservation.settle(usage ?? null, { RuntimeModel: answer.RuntimeModel ?? null });
    return answer;
  } catch (error) {
    await reservation.unknown('GOAL_ADAPTER_OUTCOME_UNCERTAIN').catch(() => {});
    throw error;
  }
}
