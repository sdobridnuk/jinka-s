// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { assessedWorker, validFindings } from './independent-assessment.js';
import { digestOf, sha256 } from './agent-commitment.js';
import { verifyGoalTestReceipt } from './goal-test-evidence.js';
import { goalReviewTestReceipts, verifyGoalReviewReceipt } from './goal-review-evidence.js';
import { containsCredentialMarker } from './mission-project-memory.js';
import { providerNeutralCheckpoint } from './provider-neutral-goal-checkpoint.js';

const requireEvidence = ok => { if (!ok) throw new Error('MODEL_ASSESSMENT_UNVERIFIED'); };
const hash = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
export const assessmentStage = stage => stage === 'VERIFYING' || stage === 'REVIEWING';

export function assessmentScope(goal, grant) {
  const worker = assessedWorker(goal);
  requireEvidence(worker.MissionID === grant.MissionID && (goal.Stage !== 'REVIEWING' || worker.WorkerID !== grant.ProfileID));
  const prior = providerNeutralCheckpoint(goal.ContextCheckpoint?.State);
  const review = goal.Stage === 'REVIEWING';
  const task = goal.MissionPlan?.Tasks.find(item => item.TaskID === grant.TaskID);
  requireEvidence(assessmentStage(goal.Stage) && grant.Stage === goal.Stage &&
    grant.Role === (review ? 'REVIEWER' : 'TEST_ENGINEER') &&
    task?.Kind === (review ? 'review' : 'test') && prior.SHA256 === goal.ContextCheckpoint.SHA256 &&
    prior.SHA256 === goal.LastCheckpoint?.SHA256 && prior.State.GoalID === goal.GoalID &&
    prior.State.MissionID === grant.MissionID && prior.State.GitHead === grant.BaseSHA &&
    goal.CompletedExecutions.includes(prior.State.ExecutionID) && prior.State.ExecutionID === goal.LastCheckpoint.ExecutionID &&
    goal.MissionPlan.PlanSHA256 === grant.PlanSHA256 &&
    (!review || goalReviewTestReceipts(goal, grant.BaseSHA)?.length > 0));
  const ids = goal.AcceptanceCriteria.filter(c => c.Kind === (review ? 'REVIEW' : 'TEST') &&
    task.CriterionIDs.includes(c.ID)).map(c => c.ID).sort();
  requireEvidence(ids.length > 0 && ids.length <= 30);
  return ids;
}

export function assessmentTerminal(goal, grant, notification) {
  const ids = assessmentScope(goal, grant);
  const text = notification.FinalOutput;
  requireEvidence(typeof text === 'string' && Buffer.byteLength(text) <= 8192 && !containsCredentialMarker(text));
  let answer;
  try { answer = JSON.parse(text); } catch { requireEvidence(false); }
  requireEvidence(answer && Object.keys(answer).sort().join() === 'CommitSHA,CriterionIDs,Findings,Summary,Verdict' &&
    answer.CommitSHA === grant.BaseSHA && Array.isArray(answer.CriterionIDs) &&
    JSON.stringify([...answer.CriterionIDs].sort()) === JSON.stringify(ids) &&
    ['ACCEPTED', 'REPAIR_REQUIRED', 'BLOCKED', 'UNKNOWN'].includes(answer.Verdict) &&
    validFindings(answer.Findings, ids) && (answer.Verdict === 'ACCEPTED' ?
      !answer.Findings.some(f => f.Severity === 'ERROR') : answer.Findings.length > 0) &&
    typeof answer.Summary === 'string' && answer.Summary.trim() && answer.Summary.length <= 1024 &&
    !/[\x00-\x1f\x7f-\x9f]/.test(answer.Summary) && !containsCredentialMarker(answer.Summary));
  return { ...answer, CriterionIDs: ids, OutputSHA256: sha256(text), ThreadID: notification.threadId, TurnID: notification.turn.id };
}

// A model verdict never creates an independent test or review receipt.
// The Controller reopens the same records before advancing the registry.
export async function collectAssessment(goal, grant, terminal, collected, read, now, synthetic = false) {
  const ids = assessmentScope(goal, grant);
  const review = goal.Stage === 'REVIEWING';
  const Kind = review ? 'REVIEW' : 'TEST';
  const hashes = collected.ReceiptSHA256;
  const repair = terminal.Verdict !== 'ACCEPTED';
  requireEvidence(collected.OutputSHA256 === terminal.OutputSHA256 && Array.isArray(hashes) &&
    hashes.length === (repair ? 0 : ids.length) && hashes.every(hash) && new Set(hashes).size === hashes.length);
  const proof = [];
  let diff;
  for (const id of hashes) {
    const record = await read(Kind, id);
    requireEvidence(record?.Version === 1 && record.Provenance === (synthetic ? 'SYNTHETIC_QUALIFICATION' : 'INDEPENDENT_EXECUTOR') &&
      record.Run.SourceSHA256 === grant.InputSHA256 && ids.includes(record.CriterionID) && !proof.some(p => p.CriterionID === record.CriterionID));
    const row = { Kind, CriterionID: record.CriterionID, CommitSHA: grant.BaseSHA, ReceiptSHA256: id };
    const context = { goal, missionID: grant.MissionID, proof: row, checkpoint: goal.ContextCheckpoint, now: now() };
    if (review) {
      requireEvidence(verifyGoalReviewReceipt(record, context) && record.ReviewerID === grant.ProfileID &&
        record.ReviewResultSHA256 === terminal.OutputSHA256 && digestOf(record.Findings) === digestOf(terminal.Findings));
      for (const hash of record.TestReceipts) {
        const test = await read('TEST', hash);
        requireEvidence(test?.Status === 'INDEPENDENT_TEST_PASS' && test.SHA256 === hash &&
          test.Provenance === record.Provenance && digestOf(test.Worker) === digestOf(record.Worker) &&
          test.Run.InvocationID !== record.Run.InvocationID && test.Run.ExecutorID !== record.ReviewerID);
      }
      const current = { Parent: record.BaseSHA, Paths: [...record.ModifiedFiles].sort() };
      requireEvidence(!diff || digestOf(diff) === digestOf(current));
      diff = current;
    } else requireEvidence(verifyGoalTestReceipt(record, context));
    proof.push(row);
  }
  return { Status: 'PASS', Assessment: { Stage: goal.Stage, Provenance: synthetic ? 'SYNTHETIC_QUALIFICATION' : 'INDEPENDENT_EXECUTOR',
    PlanSHA256: grant.PlanSHA256,
    PriorSHA256: goal.LastCheckpoint.SHA256, OutputSHA256: terminal.OutputSHA256,
    ThreadID: terminal.ThreadID, TurnID: terminal.TurnID, Proof: proof, ...(diff && { Diff: diff }) } };
}

export function assessmentSourceReceipt(scope, binding, assessment) {
  return { Status: 'PASS', SourceReceiptSHA256: digestOf({ Scope: scope, InvocationID: binding.InvocationID, Assessment: assessment }) };
}

export function assessmentReceipt(goal, scope, binding, terminal, evidence, receipt) {
  const assessment = evidence.Assessment;
  requireEvidence(digestOf(receipt) === digestOf(assessmentSourceReceipt(scope, binding, assessment)) &&
    assessment.PriorSHA256 === goal.LastCheckpoint.SHA256 && assessment.PlanSHA256 === goal.MissionPlan.PlanSHA256);
  const repair = terminal.Verdict !== 'ACCEPTED';
  const { GoalID, MissionID, TaskID, ExecutionID } = scope;
  const ContextCheckpoint = providerNeutralCheckpoint({ GoalID, MissionID, TaskID, ExecutionID,
    ContextSummary: terminal.Summary, GitHead: scope.BaseSHA, WorktreeStateSHA256: goal.ContextCheckpoint.State.WorktreeStateSHA256,
    ArtifactSHA256: [], EvidenceSHA256: [terminal.OutputSHA256, receipt.SourceReceiptSHA256, ...assessment.Proof.map(p => p.ReceiptSHA256)],
    BudgetReservationID: 'worker:' + ExecutionID, Decision: terminal.Verdict,
    NextAction: repair ? 'Replan from the verified checkpoint' : 'Reconcile the registered acceptance criteria' });
  const Outcome = terminal.Verdict === 'REPAIR_REQUIRED' ? 'REPAIR_REQUIRED' : repair ? 'INTERRUPTED' : 'SUCCESS';
  const Assessment = { Version: 1, Stage: goal.Stage, ExecutionID, Worker: assessedWorker(goal),
    Provenance: assessment.Provenance, Verdict: terminal.Verdict, Findings: terminal.Findings, Summary: terminal.Summary, OutputSHA256: terminal.OutputSHA256,
    Proof: assessment.Proof, SourceReceiptSHA256: receipt.SourceReceiptSHA256 };
  return { Status: 'PASS', Observation: { Outcome, MissionID, Assessment,
    Proof: assessment.Proof, ObservationSHA256: receipt.SourceReceiptSHA256, ContextCheckpoint, CheckpointSHA256: ContextCheckpoint.SHA256 } };
}
