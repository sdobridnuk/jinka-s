// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { digestOf, sha256 } from './agent-commitment.js';
import { containsCredentialMarker } from './mission-project-memory.js';

const requireProof = ok => { if (!ok) throw new Error('INDEPENDENT_EVIDENCE_MISMATCH'); };
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
const text = value => typeof value === 'string' && value.trim() && value.length <= 1024 &&
  !/[\x00-\x1f\x7f-\x9f]/.test(value) && !containsCredentialMarker(value);

export function sealedWorkerResult(goal, grant, binding, checkpoint) {
  const { State, SHA256 } = checkpoint;
  const worker = { Version: 1, GoalID: goal.GoalID, MissionID: grant.MissionID, TaskID: grant.TaskID,
    ExecutionID: binding.ExecutionID, WorkerID: grant.ProfileID, InvocationID: binding.InvocationID,
    AdmissionSHA256: binding.AdmissionSHA256, PlanSHA256: goal.Lease.PlanSHA256, SourceSHA: grant.BaseSHA,
    ResultSHA: State.GitHead, ArtifactSHA256: State.WorktreeStateSHA256, CheckpointSHA256: SHA256 };
  requireProof(validWorkerResult(goal, worker, checkpoint));
  return worker;
}

export function validWorkerResult(goal, w, checkpoint) {
  const state = checkpoint?.State;
  return !!w && w.Version === 1 && goal.Stage === 'RUNNING' && state && w.GoalID === goal.GoalID &&
    w.TaskID === goal.Lease.TaskID && w.ExecutionID === goal.Lease.ExecutionID &&
    w.AdmissionSHA256 === goal.Lease.AdmissionSHA256 && w.PlanSHA256 === goal.Lease.PlanSHA256 &&
    w.PlanSHA256 === goal.MissionPlan?.PlanSHA256 && w.MissionID === state.MissionID &&
    w.CheckpointSHA256 === checkpoint.SHA256 && w.ResultSHA === state.GitHead &&
    w.ArtifactSHA256 === state.WorktreeStateSHA256 && state.EvidenceSHA256.includes(w.ArtifactSHA256) &&
    id(w.WorkerID) && id(w.InvocationID) && /^[a-f0-9]{40}$/.test(w.SourceSHA) && w.SourceSHA !== w.ResultSHA;
}

export function assessedWorker(goal) {
  const row = goal.MissionTaskReceipts?.findLast(item => item.PlanSHA256 === goal.MissionPlan?.PlanSHA256 && item.WorkerResult);
  const w = row?.WorkerResult;
  requireProof(w && w.Version === 1 && w.GoalID === goal.GoalID && w.ExecutionID === row.ExecutionID &&
    w.TaskID === row.TaskID && w.PlanSHA256 === row.PlanSHA256 && w.CheckpointSHA256 === row.CheckpointSHA256 &&
    w.ResultSHA === goal.ContextCheckpoint.State.GitHead && w.ArtifactSHA256 === goal.ContextCheckpoint.State.WorktreeStateSHA256 &&
    goal.CompletedExecutions.includes(w.ExecutionID) && w.ExecutionID !== goal.Lease?.ExecutionID);
  return w;
}

export function validFindings(findings, criteria) {
  return Array.isArray(findings) && findings.length <= 12 && findings.every(f => f &&
    Object.keys(f).sort().join() === 'CriterionID,Message,Severity' && criteria.includes(f.CriterionID) &&
    ['INFO', 'WARNING', 'ERROR'].includes(f.Severity) && text(f.Message));
}

// Only the independent executor constructs this document. The trust boundary
// is the operator-owned receipt store, never a hash supplied by the Worker.
export function independentReceipt({ goal, missionID, criterion, executor, execution, completedAt,
  sourceSHA256, commands, review, provenance }) {
  const Worker = assessedWorker(goal);
  const lease = goal.Lease;
  const task = goal.MissionPlan.Tasks.find(t => t.TaskID === lease.TaskID);
  const kind = review ? 'REVIEW' : 'TEST';
  requireProof(goal.Stage === (review ? 'REVIEWING' : 'VERIFYING') && task?.Kind === kind.toLowerCase() &&
    task.CriterionIDs.includes(criterion) && goal.AcceptanceCriteria.some(c => c.ID === criterion && c.Kind === kind) &&
    Worker.MissionID === missionID && id(executor) && executor !== Worker.WorkerID &&
    id(execution.ExecutionID) && ![Worker.InvocationID, Worker.ExecutionID].includes(execution.ExecutionID) &&
    execution.State === 'SUCCESS' && execution.Empty === true && execution.ExitCode === 0 &&
    typeof execution.Output === 'string' && execution.Output.trim() && id(execution.Unit) && sha(sourceSHA256) &&
    ['SYNTHETIC_QUALIFICATION', 'INDEPENDENT_EXECUTOR'].includes(provenance) &&
    Date.parse(completedAt) >= Date.parse(lease.StartedAt) && Date.parse(completedAt) < Date.parse(goal.Deadline));
  const Run = { ExecutorID: executor, InvocationID: execution.InvocationID ?? execution.ExecutionID, Environment: execution.Unit,
    ExecutorRunID: execution.ExecutionID, ...(execution.ScriptSHA256 && { ScriptSHA256: execution.ScriptSHA256 }),
    SourceSHA256: sourceSHA256, ExitCode: 0, Empty: true, OutputSHA256: sha256(execution.Output) };
  const body = { Version: 1, Status: review ? 'INDEPENDENT_REVIEW_PASS' : 'INDEPENDENT_TEST_PASS',
    GoalID: goal.GoalID, MissionID: missionID, TaskID: lease.TaskID, ExecutionID: lease.ExecutionID,
    CriterionID: criterion, PlanSHA256: lease.PlanSHA256, AdmissionSHA256: lease.AdmissionSHA256,
    CommitSHA: Worker.ResultSHA, Worker, Run, Provenance: provenance, CompletedAt: completedAt };
  if (review) {
    requireProof(validFindings(review.Findings, task.CriterionIDs) && !review.Findings.some(f => f.Severity === 'ERROR') &&
      review.Verdict === 'ACCEPTED' && sha(review.OutputSHA256) && Run.OutputSHA256 === review.OutputSHA256 &&
      review.TestReceipts.length && review.TestReceipts.every(sha) && review.ModifiedFiles.length);
    Object.assign(body, { ReviewerID: executor, BaseSHA: Worker.SourceSHA, ModifiedFiles: review.ModifiedFiles,
      TestReceipts: review.TestReceipts, Findings: review.Findings, ReviewResultSHA256: review.OutputSHA256 });
  } else {
    requireProof(commands?.length && digestOf(commands) === digestOf(task.Acceptance.tests));
    Object.assign(body, { CommandsSHA256: digestOf(commands), ResultSHA256: digestOf({ Worker, Run, commands }) });
  }
  requireProof(Buffer.byteLength(JSON.stringify(body)) <= 3900);
  return { ...body, SHA256: sha256(JSON.stringify(body)) };
}

export function independentBinding(receipt, goal, review) {
  if (!goal.MissionTaskReceipts?.some(r => r.WorkerResult) && receipt.Version === undefined) {
    return goal.Lease?.Mode !== 'MANAGED_LOOP' && !['Worker', 'Run', 'Provenance', 'Findings'].some(key => Object.hasOwn(receipt, key));
  }
  try {
    const w = assessedWorker(goal);
    const run = receipt.Run;
    const task = goal.MissionPlan.Tasks.find(t => t.TaskID === goal.Lease.TaskID);
    if (receipt.Provenance === 'INDEPENDENT_EXECUTOR' && !review &&
        (!sha(run.ScriptSHA256) || !/^[a-f0-9]{32}$/.test(run.InvocationID))) return false;
    return receipt.Version === 1 && digestOf(receipt.Worker) === digestOf(w) && w.MissionID === receipt.MissionID &&
      ['INDEPENDENT_EXECUTOR', 'SYNTHETIC_QUALIFICATION'].includes(receipt.Provenance) &&
      id(run.ExecutorID) && id(run.ExecutorRunID) && run.ExecutorID !== w.WorkerID && id(run.InvocationID) &&
      ![w.ExecutionID, w.InvocationID].includes(run.InvocationID) && run.ExitCode === 0 && run.Empty === true &&
      sha(run.OutputSHA256) && sha(run.SourceSHA256) && id(run.Environment) &&
      (review ? receipt.ReviewerID === run.ExecutorID && receipt.BaseSHA === w.SourceSHA &&
        receipt.ReviewResultSHA256 === run.OutputSHA256 && validFindings(receipt.Findings, task.CriterionIDs) &&
        !receipt.Findings.some(f => f.Severity === 'ERROR') :
        receipt.ResultSHA256 === digestOf({ Worker: w, Run: run, commands: task.Acceptance.tests }));
  } catch { return false; }
}
