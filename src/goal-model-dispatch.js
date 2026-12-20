// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { quotaControlForRole } from './v3-quota-control.js';
import { assessmentScope, assessmentStage } from './v3-assessment.js';
import { providerNeutralCheckpoint } from './provider-neutral-goal-checkpoint.js';
import { codexBrokerScope } from './codex-broker-binding.js';
import { digestOf } from './agent-commitment.js';
import { executeGoalAdapter } from './engineering-goal-adapter.js';
import { monitoredQuota, telemetryState } from './subscription-telemetry.js';
import { commitGoalSubscriptionQuota, goalSubscriptionAdmission, priorGoalReservationSettled } from './goal-resource-accounting.js';
import { executionNetworkAllowed, profileFromGrant } from './v3-execution-route.js';
import { executionWorkerDeadline } from './execution-worker-deadline.js';

const hold = (Reason, State = 'WAITING_OWNER') => ({ Allowed: false, State, Reason });
const roles = { PLANNING: 'SUPERVISOR', RUNNING: 'WORKER', VERIFYING: 'TEST_ENGINEER', REVIEWING: 'REVIEWER' };

// Only the Controller supplies these dependencies. No Goal, IPC request or manifest
// can select the broker, provide its own authority, or opt into synthetic execution.
export function modelDispatch({ quota, adapter, broker, ledger, executionLedger = ledger, readSubscription, readLiveBound, quotaControl, qualification, now = Date.now, synthetic = false }) {
  const mode = 'MANAGED_LOOP';
  const inspect = async (goal, signal) => {
    const role = roles[goal.Stage];
    if (!role) return hold('MODEL_EXECUTION_ROLE_UNMAPPED', 'WAITING_PROVIDER');
    const executionOnly = quotaControl ? quotaControlForRole(quotaControl,role) === 'EXTERNAL' :
      broker?.executionOnly === true;
    const status = executionOnly ? null : await quota({ admission: true, signal });
    if (!executionOnly && (status?.Allowed !== true || status.HoldReason || status.PurchasedCredits !== 'NONE')) {
      return hold(status?.HoldReason ?? 'SUBSCRIPTION_ACCOUNT_HOLD', 'WAITING_QUOTA');
    }
    if (!broker || broker.enabled === false) return hold('OWNER_LIVE_APPROVAL_REQUIRED');
    if (adapter.Provenance !== (synthetic ? 'SYNTHETIC_QUALIFICATION' : 'SERVER_RUNTIME') ||
        adapter.requireMode(mode).Status !== 'PASS') return hold('CODEX_LIVE_EXECUTION_UNQUALIFIED', 'WAITING_PROVIDER');
    const grant = await broker.authorize(goal, { signal });
    if (executionOnly !== (grant?.Kind === 'V3_CODEX_EXECUTION')) {
      return hold('MODEL_EXECUTION_ROUTE_MISMATCH', 'WAITING_PROVIDER');
    }
    const profile = profileFromGrant(grant);
    if (!role || !Number.isFinite(Date.parse(goal.Deadline)) || !profile?.ModelID ||
        grant.ControllerAuthenticated !== true || grant.OwnerApproved !== true ||
        grant.GoalID !== goal.GoalID || grant.ProjectID !== goal.ProjectID || grant.Stage !== goal.Stage ||
        grant.Role !== role || grant.AdapterID !== adapter.ID || !/^[a-zA-Z0-9._:-]{1,128}$/.test(grant.MissionID ?? '') ||
        !(/^[a-zA-Z0-9._:-]{1,128}$/.test(grant.TaskID ?? '')) ||
        (goal.MissionIDs?.length && !goal.MissionIDs.includes(grant.MissionID)) || (goal.Lease?.TaskID && grant.TaskID !== goal.Lease.TaskID) ||
        !Number.isSafeInteger(grant.ExpiresAt) || grant.ExpiresAt <= now() ||
        grant.ExpiresAt > Date.parse(goal.Deadline)) return hold('MODEL_EXECUTION_AUTHORITY_REQUIRED');
    // Validate the immutable source fields before reserving any budget.
    try {
      codexBrokerScope({ ...grant, ExecutionID: goal.Lease?.ExecutionID ?? 'pending',
        AdmissionSHA256: digestOf(grant) });
    } catch { return hold('MODEL_WORKER_SOURCE_UNVERIFIED', 'WAITING_PROVIDER'); }
    if (assessmentStage(goal.Stage)) {
      try { assessmentScope(goal, grant); }
      catch { return hold('MODEL_ASSESSMENT_UNVERIFIED', 'WAITING_PROVIDER'); }
    }
    if (!Number.isSafeInteger(grant.Bounds?.TimeoutMs) || grant.Bounds.TimeoutMs <= 0 ||
        grant.Bounds.TimeoutMs > 600000 || grant.ExpiresAt > now() + 120000 ||
        grant.RegistrationSHA256 !== goal.RegistrationSHA256 || !/^[a-f0-9]{64}$/.test(grant.RegistrationSHA256 ?? '') ||
        !/^[a-zA-Z0-9._:-]{1,128}$/.test(grant.CycleKey ?? '') || !Number.isSafeInteger(grant.CycleExpiresAt) ||
        grant.CycleExpiresAt >= Date.parse(goal.Deadline) || grant.CycleExpiresAt <= now() + grant.Bounds?.TimeoutMs) {
      return hold('MODEL_MISSION_SCOPE_UNVERIFIED');
    }
    if (grant.Bounds.MaxConcurrent !== 1 || grant.Bounds.MaxSubagents !== 0 ||
        !(grant.Bounds.Network === 'APPROVED_VPN_ONLY' || profile.ProfileBinding && grant.Bounds.Network === 'HOST_OS') || grant.Bounds.PaidAPIBudgetUSD !== '0.00' ||
        grant.Bounds.PaidAPIFallback !== false || grant.Bounds.ContainmentQualified !== true ||
        (!executionOnly && grant.Bounds.TokenUsageTelemetryQualified !== true) || !executionNetworkAllowed(grant) || grant.Isolated !== true ||
        (!executionOnly && grant.SubscriptionAuthenticated !== true) || !grant.Bounds?.TimeoutMs) return hold('MODEL_ROUTE_UNVERIFIED', 'WAITING_PROVIDER');
    if (executionOnly) {
      if (grant.Bootstrap != null || broker.bootstrap || !executionLedger ||
          (profile.ProfileBinding && digestOf(executionLedger.policy()) !== broker.policy?.BudgetPolicySHA256) || executionLedger.policy().maxRequests !== 0 ||
          executionLedger.policy().ExecutionOnly !== true ||
          executionLedger.policy().maxWorkerRuns !== null ||
          !executionLedger.policy().SubscriptionProfileIDs?.includes(profile.ProfileID)) {
        return hold('MODEL_EXECUTION_LEDGER_UNVERIFIED', 'WAITING_PROVIDER');
      }
      signal.throwIfAborted();
      return { grant, profile, role, executionOnly, digest: digestOf(grant) };
    }
    const bootstrap = grant.Bootstrap == null ? undefined : {
      ApprovalSHA256: grant.Bootstrap.ApprovalSHA256, BoundReceiptSHA256: grant.Bootstrap.BoundReceiptSHA256,
      AccountSHA256: broker.account, Role: role, ProfileID: grant.ProfileID, TaskID: grant.TaskID,
      Provenance: synthetic ? 'SYNTHETIC_QUALIFICATION' : 'PROVIDER_OBSERVATION'
    };
    if (broker.bootstrap && (!qualification || !bootstrap || broker.bootstrap.approvalID !== bootstrap.ApprovalSHA256)) {
      return hold('GOAL_SUBSCRIPTION_BOOTSTRAP_HOLD', 'WAITING_QUOTA');
    }
    try {
      const capacity = await ledger.routePreflight(grant.MissionID, [profile], 1, { newMission: !goal.Lease });
      if (!capacity.Allowed || capacity.MaxRequests !== 0) {
        return hold(capacity.RemainingWorkerRuns === 0 ? 'BUDGET_WORKER_RUN_CAP' : 'BUDGET_SUBSCRIPTION_ROUTE_HOLD');
      }
      await ledger.reconcileExpiredUnusedQuota({ ObservedAt: status.LastSuccessfulMeasurement,
        ResetAt: status.Weekly.ResetsAt, WindowContractSHA256: status.WindowContractSHA256 });
      signal.throwIfAborted();
      let existing = (await ledger.quotaCommitments()).find(row => row.MissionID === grant.MissionID);
      if (bootstrap || existing?.Bootstrap || /^bootstrap-0[1-4]$/.test(grant.MissionID)) {
        if (!qualification || !bootstrap || !broker.bootstrap || !/^bootstrap-0[1-4]$/.test(grant.MissionID) ||
            grant.CycleKey !== grant.MissionID || grant.ExpiresAt > grant.CycleExpiresAt) {
          return hold('GOAL_SUBSCRIPTION_BOOTSTRAP_HOLD', 'WAITING_QUOTA');
        }
        const step = Number(grant.MissionID.at(-1));
        if (!existing && !goal.Lease) {
          existing = await qualification.prepareBootstrap({ ledger, goal, step, signal,
            readSubscription: () => readSubscription({ signal }), synthetic, now, cycleExpiresAt: grant.CycleExpiresAt,
            attest: scope => broker.bootstrap.attest(scope, grant) });
        } else if (existing?.Bootstrap) {
          const first = ![...ledger.replay().values()].some(record => record.MissionID === grant.MissionID);
          await broker.bootstrap.attest(qualification.bootstrapScope(goal, step, synthetic), grant, { first });
        }
        if (!existing?.Bootstrap || existing.Key !== grant.CycleKey ||
            Date.parse(existing.ExpiresAt) !== grant.CycleExpiresAt || grant.ExpiresAt > grant.CycleExpiresAt) {
          return hold('GOAL_SUBSCRIPTION_BOOTSTRAP_HOLD', 'WAITING_QUOTA');
        }
      } else if (!existing && !goal.Lease && goal.Stage === 'PLANNING') {
        await commitGoalSubscriptionQuota({ ledger, goal, readLiveBound, qualification, missionID: grant.MissionID, key: grant.CycleKey,
          durationMs: grant.CycleExpiresAt - now(), expiresAt: grant.CycleExpiresAt,
          readSubscription: () => readSubscription({ signal }), signal, now });
      } else if (existing?.Key !== grant.CycleKey || existing?.RegistrationSHA256 !== goal.RegistrationSHA256 ||
          Date.parse(existing.ExpiresAt) !== grant.CycleExpiresAt) {
        return hold('MODEL_MISSION_COMMITMENT_MISMATCH', 'WAITING_QUOTA');
      }
      await goalSubscriptionAdmission({ ledger, goal, bootstrap, readLiveBound, qualification, signal, missionID: grant.MissionID, timeoutMs: grant.Bounds.TimeoutMs,
        readSubscription, now });
    } catch (error) {
      return hold(/^(GOAL_SUBSCRIPTION_|BOOTSTRAP_|BUDGET_QUOTA_|QUOTA_|FORECAST_OWNER_)[A-Z_]+$/.test(error.message) ? error.message : 'SUBSCRIPTION_PREFLIGHT_HOLD', 'WAITING_QUOTA');
    }
    signal.throwIfAborted();
    return { grant, profile, role, bootstrap, digest: digestOf(grant) };
  };
  return {
    async reconcile(registry, { localLedger } = {}) {
      if (!broker || !ledger || broker.executionOnly === true) return;
      // Only commitments previously created by the INTERNAL path are eligible here.
      // EXTERNAL dispatch records have no quota commitment and are never reconciled here.
      const active = (await ledger.quotaCommitments()).filter(row => row.State === 'ACTIVE');
      if (active.length !== 1 || !active[0].RegistrationSHA256) return;
      const [row] = active;
      if ((row.Fixture && !synthetic) || (broker.enabled === false && !row.Bootstrap)) return;
      const goal = await registry.show(row.GoalID);
      if (row.Bootstrap) {
        if (!qualification) return;
        const scope = row.Bootstrap;
        if (!broker.bootstrap || broker.bootstrap.approvalID !== scope.ApprovalSHA256 ||
            scope.AccountSHA256 !== broker.account || goal.Lease || !goal.MissionIDs.includes(row.MissionID) ||
            scope.Provenance !== (synthetic ? 'SYNTHETIC_QUALIFICATION' : 'PROVIDER_OBSERVATION') ||
            (scope.MaxCalls > 1 && goal.CurrentStatus !== 'COMPLETED')) return;
        const runs = [...ledger.replay().values()].filter(record => record.MissionID === row.MissionID);
        if (runs.length !== scope.MaxCalls || runs.some(run => run.State !== 'SETTLED')) return;
        const finality = await broker.bootstrap.finality(row, goal, runs);
        if (!finality) return;
        try {
          return await qualification.settleBootstrap({ ledger, missionID: row.MissionID, finality, readSubscription, now });
        } catch (error) {
          if (error.message !== 'BOOTSTRAP_WAIT_FOR_TELEMETRY') throw error;
          return;
        }
      }
      if (goal.CurrentStatus !== 'COMPLETED' || goal.Lease || goal.RegistrationSHA256 !== row.RegistrationSHA256 ||
          !goal.MissionIDs.includes(row.MissionID) || !goal.LastCheckpoint?.SHA256) return;
      const runs = [...ledger.replay().values()].filter(record => record.MissionID === row.MissionID);
      if (!runs.length || !goal.CompletedExecutions.includes(goal.LastCheckpoint.ExecutionID)) return;
      let settlements = runs;
      if (qualification?.appliesBound?.(goal)) {
        try { settlements = qualification.settleBound(goal, runs, localLedger); }
        catch { return; }
      } else if (!runs.some(run => run.ExecutionID === goal.LastCheckpoint.ExecutionID)) {
        // A completed independent local review may follow a subscription Worker.
        // Match every task to its own settled resource record before releasing quota.
        const terminal = goal.ContextCheckpoint;
        if (!localLedger || terminal?.SHA256 !== goal.LastCheckpoint.SHA256 ||
            terminal.State?.ExecutionID !== goal.LastCheckpoint.ExecutionID ||
            terminal.State.MissionID !== row.MissionID || terminal.State.GoalID !== goal.GoalID ||
            !priorGoalReservationSettled(localLedger, goal, terminal.State)) return;
        const local = [...localLedger.replay().values()].filter(record => record.MissionID === row.MissionID);
        const tasks = goal.MissionTaskReceipts ?? [];
        const plan = goal.MissionPlan;
        const records = [...local, ...runs];
        if (!plan?.Binding || !tasks.length || tasks.length !== plan.Tasks.length ||
            new Set(tasks.map(task => task.TaskID)).size !== tasks.length ||
            new Set(tasks.map(task => task.ExecutionID)).size !== tasks.length ||
            tasks.some(task => task.PlanSHA256 !== plan.PlanSHA256 ||
              !plan.Tasks.some(expected => expected.TaskID === task.TaskID)) ||
            providerNeutralCheckpoint(terminal.State).SHA256 !== terminal.SHA256 ||
            !goal.Evidence.some(item => item.Kind === 'REVIEW' && item.CommitSHA === terminal.State.GitHead &&
              terminal.State.EvidenceSHA256.includes(item.ReceiptSHA256)) ||
            !local.length || local.some(record => record.State !== 'SETTLED' || record.BillingClass !== 'LOCAL' ||
            record.ProjectID !== goal.ProjectID || !goal.CompletedExecutions.includes(record.ExecutionID)) ||
            !tasks.some(task => task.ExecutionID === terminal.State.ExecutionID &&
              task.CheckpointSHA256 === terminal.SHA256 && task.TaskID === terminal.State.TaskID) ||
            !runs.some(run => tasks.some(task => task.ExecutionID === run.ExecutionID && task.TaskID === run.TaskID)) ||
            tasks.some(task => records.filter(record => record.ExecutionID === task.ExecutionID &&
              record.TaskID === task.TaskID && record.RequestID === 'worker:' + task.ExecutionID).length !== 1)) return;
        settlements = records;
      }
      if (runs.some(run => run.State !== 'SETTLED' || run.BillingClass !== 'CLI_SUBSCRIPTION' ||
            run.GoalQuotaCommitmentAt !== row.At || run.ProjectID !== goal.ProjectID ||
            run.RuntimeModel !== run.RequestedModel || !goal.CompletedExecutions.includes(run.ExecutionID))) return;
      const report = await readSubscription();
      const at = now();
      const quota = monitoredQuota(report, { now: at, priority: goal.Priority });
      if (telemetryState(report, at, undefined, broker.account).Admission !== 'CHECK_GOVERNOR') return;
      if (!quota.Allowed || report.PurchasedCredits !== 'NONE' || report.AutomaticReloadDisabled !== true ||
          report.AutomaticPaidResetDisabled !== true || quota.WindowContractSHA256 !== row.WindowContractSHA256 ||
          !(report.Raw.ObservedAt > Math.max(...settlements.map(run => Date.parse(run.SettledAt))))) return;
      return ledger.finishQuota(row.MissionID, { Key: row.Key, Complete: true, Attribution: 'ACCOUNT_WIDE',
        ActualObservedCost: null, PredictedCost: row.LiveBound?.ReservedPoints ?? row.Prediction.P95Cost, ReserveBefore: row.ReserveBefore,
        ReserveAfter: quota.Weekly.RemainingPercent, CheckpointSHA256: goal.LastCheckpoint.SHA256,
        ObservedAt: quota.LastSuccessfulMeasurement });
    },
    async admit(goal, { signal }) {
      const row = await inspect(goal, signal);
      if (!row.grant) return row;
      return { Allowed: true, Stage: goal.Stage, Revision: goal.Revision, ExpiresAt: row.grant.ExpiresAt,
        AdmissionSHA256: row.digest, AdapterID: adapter.ID, Mode: mode,
        ...(row.grant.ActivationSHA256 && {ActivationSHA256:row.grant.ActivationSHA256}) };
    },
    async execute(goal, { signal, persistObservation }) {
      const lease = goal.Lease;
      if (!lease?.DispatchAuthorizedAt || lease.Mode !== mode || lease.AdapterID !== adapter.ID ||
          lease.Stage !== goal.Stage || !(lease.AdmissionExpiresAt > now())) throw new Error('MODEL_DISPATCH_LEASE_INVALID');
      const row = await inspect(goal, signal);
      if (!row.grant || row.digest !== lease.AdmissionSHA256) throw new Error(row.Reason ?? 'MODEL_AUTHORITY_CHANGED');
      const { MissionID: missionID, TaskID: taskID, Bounds: bounds } = row.grant;
      signal.throwIfAborted();
      const currentLedger = row.executionOnly ? executionLedger : ledger;
      const bindingPolicy = await currentLedger.bindLimits(missionID, '0.00', { newMission: true });
      if (!bindingPolicy || bindingPolicy.MissionID !== missionID) throw new Error('BUDGET_MISSION_POLICY_REQUIRED');
      return broker.withWorker(goal, row.grant, { signal }, async ({ binding, inspectWorker, verify }) => {
        if (!binding || typeof inspectWorker !== 'function') throw new Error('CODEX_WORKER_BINDING_REQUIRED');
        const result = await executeGoalAdapter({ goal, ledger:currentLedger, adapter, mode, missionID, taskID, role: row.role,
          profile: row.profile, bounds, executionOnly: row.executionOnly, bootstrap: row.bootstrap, readSubscription, readLiveBound, qualification, signal, persistObservation, verify, now,
          workerBinding: binding, inspectWorker, allowSynthetic: synthetic,
          executionDeadline: executionWorkerDeadline(goal, row.grant)?.hardEnd });
        return result.Observation;
      });
    }
  };
}
