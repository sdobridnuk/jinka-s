// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { independentBinding } from './independent-assessment.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { digestOf } from './agent-commitment.js';

const sha256 = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const fields = ['Worker', 'Run', 'Version', 'Provenance', 'Status', 'GoalID', 'MissionID', 'TaskID', 'ExecutionID', 'CriterionID', 'PlanSHA256', 'AdmissionSHA256',
  'CommitSHA', 'CommandsSHA256', 'ResultSHA256', 'CompletedAt', 'SHA256'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const matches = (value, grammar) => typeof value === 'string' && grammar.test(value);

export function verifyGoalTestReceipt(receipt, { goal, missionID, proof, checkpoint, now = Date.now() }) {
  const task = goal.MissionPlan?.Tasks?.find(item => item.TaskID === goal.Lease?.TaskID);
  const completed = Date.parse(receipt?.CompletedAt);
  const started = Date.parse(goal.Lease?.StartedAt);
  const deadline = Date.parse(goal.Deadline);
  if (!receipt || !independentBinding(receipt, goal, false) || !Object.keys(receipt).every(key => fields.includes(key)) || proof.Kind !== 'TEST' ||
      receipt.Status !== 'INDEPENDENT_TEST_PASS' || goal.Stage !== 'VERIFYING' || !goal.MissionIDs.includes(missionID) ||
      task?.Kind !== 'test' || !task.CriterionIDs.includes(proof.CriterionID) ||
      !Array.isArray(task.Acceptance?.tests) || !task.Acceptance.tests.length ||
      receipt.GoalID !== goal.GoalID || receipt.MissionID !== missionID || receipt.TaskID !== task.TaskID ||
      receipt.ExecutionID !== goal.Lease.ExecutionID || receipt.CriterionID !== proof.CriterionID ||
      !matches(receipt.AdmissionSHA256, sha256) || receipt.AdmissionSHA256 !== goal.Lease.AdmissionSHA256 ||
      !matches(receipt.PlanSHA256, sha256) || receipt.PlanSHA256 !== goal.Lease.PlanSHA256 ||
      receipt.PlanSHA256 !== goal.MissionPlan.PlanSHA256 || receipt.CommandsSHA256 !== digestOf(task.Acceptance.tests) ||
      !matches(receipt.CommitSHA, commit) || receipt.CommitSHA !== proof.CommitSHA ||
      receipt.CommitSHA !== goal.ContextCheckpoint?.State?.GitHead || receipt.CommitSHA !== checkpoint?.State?.GitHead ||
      ![completed, started, deadline, now].every(Number.isFinite) || completed < started || completed > Math.min(deadline, now) ||
      !matches(receipt.ResultSHA256, sha256) || !matches(receipt.SHA256, sha256) || receipt.SHA256 !== proof.ReceiptSHA256) {
    return false;
  }
  const { SHA256, ...body } = receipt;
  return digest(body) === SHA256;
}

export async function readOperatorGoalReceipt(directory, receiptSHA256) {
  if (!matches(receiptSHA256, sha256)) return null;
  const root = await lstat(directory);
  if (!root.isDirectory() || root.uid !== 0 || root.mode & 0o022) return null;
  const file = await open(join(directory, receiptSHA256 + '.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const state = await file.stat();
    if (!state.isFile() || state.uid !== 0 || state.nlink !== 1 || state.mode & 0o022 || state.size > 4096) return null;
    const receipt = JSON.parse(await file.readFile('utf8'));
    if (!receipt || receipt.SHA256 !== receiptSHA256) return null;
    const { SHA256, ...body } = receipt;
    return digest(body) === SHA256 ? receipt : null;
  } finally { await file.close(); }
}

// Only the host composition root chooses the operator's receipt store.
export const operatorGoalReceiptReader = (root) => async (kind, receiptSHA256) => {
  if (process.platform !== 'linux' || !['TEST', 'REVIEW'].includes(kind)) return null;
  const directory = resolve(root, kind === 'TEST' ? 'test-evidence' : 'review-evidence');
  if (await realpath(directory) !== directory) return null;
  return readOperatorGoalReceipt(directory, receiptSHA256);
};

export const operatorGoalTestEvidence = (directory, { synthetic = false } = {}) => async request => {
  const receipt = await readOperatorGoalReceipt(directory, request.proof.ReceiptSHA256);
  return !!receipt && (receipt.Provenance === 'SYNTHETIC_QUALIFICATION') === synthetic && verifyGoalTestReceipt(receipt, request);
};
