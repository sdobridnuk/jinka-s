// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { digestOf } from './agent-commitment.js';
import { executeGoalAdapter } from './engineering-goal-adapter.js';
import { nextGoalMissionTask } from './engineering-goal-plan.js';
import { priorGoalReservationSettled } from './goal-resource-accounting.js';
import { verifyGoalTestReceipt } from './goal-test-evidence.js';
import { assessedWorker } from './independent-assessment.js';
import { providerNeutralCheckpoint } from './provider-neutral-goal-checkpoint.js';
import { deterministicGoalAdapter } from './goal-adapters.js';

const requireTest = ok => { if (!ok) throw new Error('INDEPENDENT_TEST_SCOPE_UNVERIFIED'); };
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const profile = { Provider: 'local', Runtime: 'Local', ModelID: 'independent-systemd-check', ProfileID: 'INDEPENDENT_LOCAL' };
const fixtureBounds = { TimeoutMs: 20000, MaxConcurrent: 1, MaxSubagents: 0, DiskBytes: 32 * 1024 * 1024,
  DiskReserved: true, Network: 'PRIVATE', PaidAPIBudgetUSD: '0.00', PaidAPIFallback: false,
  CPUPercent: 25, MemoryBytes: 128 * 1024 * 1024, ContainmentQualified: true };

export function independentTestScope(goal, workerLedger, policy, bindRevision = false) {
  const worker = assessedWorker(goal);
  const prior = providerNeutralCheckpoint(goal.ContextCheckpoint.State);
  const next = nextGoalMissionTask(goal.MissionPlan, goal.MissionTaskReceipts);
  const task = goal.MissionPlan.Tasks.find(row => row.TaskID === next?.TaskID);
  requireTest(goal.Stage === 'VERIFYING' && !goal.StopRequested && next?.Stage === 'VERIFYING' &&
    task?.Kind === 'test' && task.Acceptance.tests.length && next.CriterionIDs.length === 1 &&
    goal.AcceptanceCriteria.some(c => c.Kind === 'TEST' && c.ID === next.CriterionIDs[0]) &&
    prior.SHA256 === goal.ContextCheckpoint.SHA256 && prior.SHA256 === goal.LastCheckpoint?.SHA256 &&
    prior.SHA256 === worker.CheckpointSHA256 && prior.State.ExecutionID === worker.ExecutionID &&
    goal.LastCheckpoint.ExecutionID === worker.ExecutionID && prior.State.GoalID === goal.GoalID &&
    prior.State.MissionID === worker.MissionID && goal.MissionIDs.includes(worker.MissionID) &&
    priorGoalReservationSettled(workerLedger, goal, prior.State));
  const scope = { ...((bindRevision) && { Revision: goal.Revision - (goal.Lease ? 2 : 0) }),
    GoalID: goal.GoalID, RegistrationSHA256: goal.RegistrationSHA256, ProjectID: goal.ProjectID,
    MissionID: worker.MissionID, TaskID: task.TaskID, CriterionID: next.CriterionIDs[0], CommitSHA: worker.ResultSHA,
    CheckpointSHA256: prior.SHA256, PlanSHA256: goal.MissionPlan.PlanSHA256,
    CommandsSHA256: digestOf(task.Acceptance.tests), BudgetPolicySHA256: digestOf(policy) };
  return { scope, prior };
}

// The host supplies an already enrolled local Ledger and a protected executor.
// Goal text cannot select an executable, funding source or receipt directory.
export function independentTestDispatch({ ledger, workerLedger, authorize, run, readReceipt, bindRevision = false, now = Date.now, qualification }) {
  const resources = goal => qualification?.resources?.(goal, fixtureBounds) ?? fixtureBounds;
  const inspect = async (goal, signal) => {
    const bounds = resources(goal);
    signal.throwIfAborted();
    const status = await ledger.status();
    const policy = ledger.policy();
    const localRuns = qualification?.hasLocalReleases?.(goal) ? await ledger.localTestRuns?.() : null;
    requireTest(!status.PolicyMismatch && !status.RecoveryRequired && status.UnknownExposure === 0 &&
      policy.maxRequests === 0 && policy.maxCost === 0 && !policy.SubscriptionProfileIDs &&
      Number.isSafeInteger(policy.maxWorkerRuns) && (localRuns?.length ?? status.WorkerRuns) < policy.maxWorkerRuns);
    const { scope, prior } = independentTestScope(goal, workerLedger, policy, bindRevision || qualification?.bindRevision?.(goal) === true);
    const grant = await authorize(structuredClone(scope), signal);
    const synthetic = qualification?.synthetic?.(goal) === true;
    requireTest(grant?.ScopeSHA256 === digestOf(scope) && grant.Provenance ===
      (synthetic ? 'SYNTHETIC_QUALIFICATION' : 'INDEPENDENT_EXECUTOR') &&
      hash(grant.SourceSHA256) && hash(grant.ScriptSHA256) && hash(grant.ApprovalSHA256) &&
      Number.isSafeInteger(grant.ExpiresAt) && grant.ExpiresAt > now() + bounds.TimeoutMs &&
      grant.ExpiresAt <= Math.min(Date.parse(goal.Deadline), now() + 120000));
    signal.throwIfAborted();
    return { grant, scope, prior, admission: digestOf({ scope, grant }) };
  };
  return {
    async admit(goal, { signal }) {
      try {
        const { grant, admission } = await inspect(goal, signal);
        return { Allowed: true, Stage: goal.Stage, Revision: goal.Revision, ExpiresAt: grant.ExpiresAt,
          AdmissionSHA256: admission, AdapterID: 'local-deterministic', Mode: 'DETERMINISTIC',
          ...(qualification?.activation?.(goal) === true && {ActivationSHA256:digestOf(grant)}) };
      } catch {
        return { Allowed: false, State: 'WAITING_PROVIDER', Reason: 'INDEPENDENT_TEST_SCOPE_UNVERIFIED' };
      }
    },
    async execute(goal, { signal, persistObservation }) {
      const { grant, scope, prior, admission } = await inspect(goal, signal);
      const bounds = resources(goal);
      const lease = goal.Lease;
      requireTest(lease?.DispatchAuthorizedAt && lease.AdmissionSHA256 === admission &&
        lease.AdmissionExpiresAt === grant.ExpiresAt && lease.TaskID === scope.TaskID &&
        lease.PlanSHA256 === scope.PlanSHA256 && goal.CurrentStatus === 'VERIFYING');
      const adapter = deterministicGoalAdapter({ verifySHA256: grant.ScriptSHA256,
        verifier: async (_, context) => {
          const row = ledger.replay().get(context.reservation.RequestID);
          requireTest(row?.State === 'SENT' && row.ExecutionID === lease.ExecutionID &&
            row.BillingClass === 'LOCAL' && row.TaskID === scope.TaskID && row.MissionID === scope.MissionID &&
            grant.ExpiresAt > now() + bounds.TimeoutMs);
          return run({ scope, grant, lease, signal: context.signal });
        } });
      const result = await executeGoalAdapter({ adapter, mode: 'DETERMINISTIC', goal, missionID: scope.MissionID,
        taskID: scope.TaskID, role: 'TEST_ENGINEER', ledger, profile, bounds, signal, persistObservation, now,
        async verify({ evidence, reservation, signal: verifySignal }) {
          const id = evidence.Data;
          requireTest(hash(id));
          const receipt = await readReceipt(id, verifySignal);
          const proof = { CriterionID: scope.CriterionID, Kind: 'TEST', ReceiptSHA256: id, CommitSHA: scope.CommitSHA };
          const ContextCheckpoint = providerNeutralCheckpoint({ GoalID: goal.GoalID, MissionID: scope.MissionID,
            TaskID: scope.TaskID, ExecutionID: lease.ExecutionID, ContextSummary: 'Independent test of the Worker commit',
            GitHead: scope.CommitSHA, WorktreeStateSHA256: prior.State.WorktreeStateSHA256,
            ArtifactSHA256: [], EvidenceSHA256: [id], BudgetReservationID: reservation.RequestID,
            Decision: 'Verified independent test receipt', NextAction: 'Independent review' });
          requireTest(receipt?.Provenance === grant.Provenance && receipt.Run?.ScriptSHA256 === grant.ScriptSHA256 &&
            receipt.Run.SourceSHA256 === grant.SourceSHA256 && now() < grant.ExpiresAt &&
            verifyGoalTestReceipt(receipt, { goal, missionID: scope.MissionID, proof, checkpoint: ContextCheckpoint, now: now() }));
          return { Status: 'PASS', Observation: { Outcome: 'SUCCESS', ObservationSHA256: id,
            CheckpointSHA256: ContextCheckpoint.SHA256, ContextCheckpoint, MissionID: scope.MissionID, Proof: [proof] } };
        }
      });
      return result.Observation;
    }
  };
}
