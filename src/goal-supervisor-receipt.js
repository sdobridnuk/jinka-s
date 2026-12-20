// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { digestOf, sha256 } from './agent-commitment.js';
import { bindGoalMissionPlan } from './engineering-goal-plan.js';
import { containsCredentialMarker } from './mission-project-memory.js';
import { providerNeutralCheckpoint } from './provider-neutral-goal-checkpoint.js';

const requirePlan = ok => { if (!ok) throw new Error('MODEL_SUPERVISOR_PLAN_UNVERIFIED'); };

// The Broker owns the terminal response. The Connector cannot substitute a
// second plan during collection, nor supply a Goal observation or test proof.
export function supervisorTerminal(goal, scope, binding, notification, grant, validatePlan) {
  const text = notification.FinalOutput;
  requirePlan(goal.Stage === 'PLANNING' && goal.GoalID === scope.GoalID &&
    goal.Lease.ExecutionID === binding.ExecutionID && goal.Lease.AdmissionSHA256 === binding.AdmissionSHA256 &&
    typeof text === 'string' && Buffer.byteLength(text) <= 32768 && !containsCredentialMarker(text));
  let proposal;
  try { proposal = JSON.parse(text); } catch { requirePlan(false); }
  requirePlan(proposal && Object.keys(proposal).length === 1 && Array.isArray(proposal.tasks));
  const plan = bindGoalMissionPlan(goal, proposal.tasks);
  const profileExecution = !!grant?.ConnectionProfile;
  if (profileExecution) requirePlan(grant.Kind === 'V3_CODEX_EXECUTION' && grant.Role === 'SUPERVISOR' &&
    grant.Stage === 'PLANNING' && grant.GoalID === goal.GoalID && grant.ProjectID === goal.ProjectID &&
    grant.RegistrationSHA256 === goal.RegistrationSHA256 && digestOf(grant) === binding.AdmissionSHA256);
  if (!profileExecution && validatePlan) requirePlan(validatePlan(goal, plan) === true);
  requirePlan(!containsCredentialMarker(JSON.stringify(plan.Tasks)) && plan.PlanSHA256 !== goal.MissionPlan?.PlanSHA256);
  const proof = { OutputSHA256: sha256(text), PlanSHA256: plan.PlanSHA256,
    ThreadID: notification.threadId, TurnID: notification.turn.id };
  return { tasks: plan.Tasks, proof };
}

export function planningSourceReceipt(scope, binding, proof) {
  requirePlan([proof?.PlanSHA256, proof?.OutputSHA256].every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) &&
    [proof.ThreadID, proof.TurnID].every(id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,100}$/.test(id)));
  return { Status: 'PASS', SourceReceiptSHA256: digestOf({ Stage: 'PLANNING', Scope: scope,
    InvocationID: binding.InvocationID, Proof: proof }) };
}

export function supervisorReceipt(scope, binding, terminal, receipt) {
  const { tasks, proof } = terminal;
  requirePlan(digestOf(receipt) === digestOf(planningSourceReceipt(scope, binding, proof)));
  const { GoalID, MissionID, TaskID, ExecutionID, BaseSHA, InputSHA256 } = scope;
  const ContextCheckpoint = providerNeutralCheckpoint({ GoalID, MissionID, TaskID, ExecutionID,
    ContextSummary: 'Supervisor plan bound to the admitted source and acceptance criteria',
    GitHead: BaseSHA, WorktreeStateSHA256: InputSHA256, ArtifactSHA256: [proof.PlanSHA256],
    EvidenceSHA256: [proof.OutputSHA256, receipt.SourceReceiptSHA256], BudgetReservationID: 'worker:' + ExecutionID,
    Decision: 'Plan validated', NextAction: 'Recheck admission for the next registered task' });
  return { Status: 'PASS', Observation: { Outcome: 'SUCCESS', MissionID, Plan: tasks,
    ObservationSHA256: receipt.SourceReceiptSHA256, ContextCheckpoint, CheckpointSHA256: ContextCheckpoint.SHA256 } };
}
