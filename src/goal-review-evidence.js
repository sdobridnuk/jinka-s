// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { independentBinding } from './independent-assessment.js';
import { createHash } from 'node:crypto';
import { readOperatorGoalReceipt } from './goal-test-evidence.js';

const sha = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const actor = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const fields = ['Worker', 'Run', 'Version', 'Provenance', 'Findings', 'Status', 'GoalID', 'MissionID', 'TaskID', 'ExecutionID', 'CriterionID', 'AdmissionSHA256',
  'PlanSHA256', 'BaseSHA', 'CommitSHA', 'ModifiedFiles', 'ReviewerID', 'TestReceipts', 'ReviewResultSHA256', 'CompletedAt', 'SHA256'];
const matches = (value, grammar) => typeof value === 'string' && grammar.test(value);

export function goalReviewTestReceipts(goal, commitSHA) {
  const required = goal.AcceptanceCriteria.filter(criterion => criterion.Kind === 'TEST');
  if (!required.length) return null;
  const receipts = required.map(criterion => goal.Evidence.find(proof =>
    proof.CriterionID === criterion.ID && proof.Kind === 'TEST' && proof.CommitSHA === commitSHA)?.ReceiptSHA256);
  return receipts.every(value => matches(value, sha)) ? receipts.sort() : null;
}

export function verifyGoalReviewReceipt(receipt, { goal, missionID, proof, checkpoint, now = Date.now() }) {
  const task = goal.MissionPlan?.Tasks?.find(item => item.TaskID === goal.Lease?.TaskID);
  const completed = Date.parse(receipt?.CompletedAt);
  const started = Date.parse(goal.Lease?.StartedAt);
  const deadline = Date.parse(goal.Deadline);
  if (!receipt || !independentBinding(receipt, goal, true) || !Object.keys(receipt).every(key => fields.includes(key)) || proof.Kind !== 'REVIEW' ||
      receipt.Status !== 'INDEPENDENT_REVIEW_PASS' || goal.Stage !== 'REVIEWING' || !goal.MissionIDs.includes(missionID) ||
      task?.Kind !== 'review' || !task.CriterionIDs.includes(proof.CriterionID) ||
      receipt.GoalID !== goal.GoalID || receipt.MissionID !== missionID || receipt.TaskID !== task.TaskID ||
      receipt.ExecutionID !== goal.Lease.ExecutionID || receipt.CriterionID !== proof.CriterionID ||
      receipt.AdmissionSHA256 !== goal.Lease.AdmissionSHA256 || !matches(receipt.AdmissionSHA256, sha) ||
      receipt.PlanSHA256 !== goal.Lease.PlanSHA256 || receipt.PlanSHA256 !== goal.MissionPlan.PlanSHA256 ||
      !matches(receipt.PlanSHA256, sha) || !matches(receipt.ReviewerID, actor) ||
      goal.AssignedWorkers?.some(worker => worker === receipt.ReviewerID || worker?.AgentID === receipt.ReviewerID) ||
      !matches(receipt.BaseSHA, commit) || receipt.BaseSHA === receipt.CommitSHA ||
      !Array.isArray(receipt.ModifiedFiles) || !receipt.ModifiedFiles.length || receipt.ModifiedFiles.length > 200 ||
      new Set(receipt.ModifiedFiles).size !== receipt.ModifiedFiles.length ||
      !receipt.ModifiedFiles.every(path => matches(path, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,240}$/) &&
        path.split('/').every(part => part && part !== '.' && part !== '..')) ||
      !matches(receipt.CommitSHA, commit) || receipt.CommitSHA !== proof.CommitSHA ||
      receipt.CommitSHA !== goal.ContextCheckpoint?.State?.GitHead || receipt.CommitSHA !== checkpoint?.State?.GitHead ||
      ![completed, started, deadline, now].every(Number.isFinite) || completed < started || completed > Math.min(deadline, now) ||
      !matches(receipt.ReviewResultSHA256, sha) || !matches(receipt.SHA256, sha) || receipt.SHA256 !== proof.ReceiptSHA256) {
    return false;
  }
  const test = goalReviewTestReceipts(goal, receipt.CommitSHA);
  if (!test || !Array.isArray(receipt.TestReceipts) || JSON.stringify(receipt.TestReceipts) !== JSON.stringify(test)) return false;
  const { SHA256, ...body } = receipt;
  return createHash('sha256').update(JSON.stringify(body)).digest('hex') === SHA256;
}

export function operatorGoalReviewEvidence(directory, testDirectory, { synthetic = false } = {}) {
  return async request => {
    const review = await readOperatorGoalReceipt(directory, request.proof.ReceiptSHA256);
    if (!verifyGoalReviewReceipt(review, request) || (review.Provenance === 'SYNTHETIC_QUALIFICATION') !== synthetic) return false;
    for (const hash of review.TestReceipts) {
      const test = await readOperatorGoalReceipt(testDirectory, hash);
      if (test?.Status !== 'INDEPENDENT_TEST_PASS' || test.GoalID !== review.GoalID ||
          test.CommitSHA !== review.CommitSHA || test.MissionID !== review.MissionID ||
          test.Provenance !== review.Provenance || review.Version === 1 && (test.Version !== 1 ||
          JSON.stringify(test.Worker) !== JSON.stringify(review.Worker) || test.Run.InvocationID === review.Run.InvocationID ||
          test.Run.ExecutorID === review.ReviewerID) || test.PlanSHA256 !== review.PlanSHA256 || test.ExecutionID === review.ExecutionID) return false;
    }
    return true;
  };
}
