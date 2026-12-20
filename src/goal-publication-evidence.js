// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';

const repositoryID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u;
const sha256 = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const branch = /^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,110}$/;
const receiptFields = ['Status', 'Repository', 'HeadBranch', 'HeadSHA', 'BaseBranch', 'BaseSHA', 'PullRequest', 'URL',
  'CheckedAt', 'MissionID', 'EvidenceSHA256', 'SHA256'];

export function goalReleaseEvidenceDigest(goal, head, pendingProof = []) {
  const required = goal.AcceptanceCriteria.filter(criterion => criterion.Kind === 'TEST' || criterion.Kind === 'REVIEW');
  if (!required.some(criterion => criterion.Kind === 'TEST') || !required.some(criterion => criterion.Kind === 'REVIEW')) return null;
  const evidence = new Map([...goal.Evidence, ...pendingProof].map(row => [row.CriterionID, row]));
  const rows = required.map(criterion => {
    const row = evidence.get(criterion.ID);
    return row?.Kind === criterion.Kind && row.CommitSHA === head && sha256.test(row.ReceiptSHA256) ?
      [row.CriterionID, row.Kind, row.ReceiptSHA256] : null;
  });
  if (rows.some(row => row === null)) return null;
  rows.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return createHash('sha256').update(JSON.stringify([goal.GoalID, goal.ProjectID, head, rows])).digest('hex');
}

export function verifyGoalPublicationReceipt(receipt, { goal, missionID, proof, expectedEvidenceSHA256, repository }) {
  if (!receipt || !Object.keys(receipt).every(key => receiptFields.includes(key)) ||
      !repositoryID.test(repository ?? '') || !goal.MissionIDs.includes(missionID) ||
      receipt.Repository !== repository || receipt.MissionID !== missionID ||
      receipt.Status !== 'PUBLISHED_READBACK_VERIFIED' || receipt.HeadSHA !== proof.CommitSHA ||
      !commit.test(receipt.HeadSHA) || !commit.test(receipt.BaseSHA) || receipt.HeadSHA === receipt.BaseSHA ||
      receipt.HeadBranch !== 'engineering/mission-' + missionID || !branch.test(receipt.BaseBranch) ||
      receipt.HeadBranch === receipt.BaseBranch ||
      !Number.isSafeInteger(receipt.PullRequest) || receipt.PullRequest < 1 ||
      receipt.URL !== 'https://github.com/' + receipt.Repository + '/pull/' + receipt.PullRequest ||
      receipt.URL !== proof.GitHubURL || !Number.isFinite(Date.parse(receipt.CheckedAt)) ||
      !sha256.test(receipt.EvidenceSHA256) || (expectedEvidenceSHA256 !== undefined &&
        receipt.EvidenceSHA256 !== expectedEvidenceSHA256) || receipt.SHA256 !== proof.ReceiptSHA256) return false;
  const { SHA256, ...fields } = receipt;
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex') === SHA256;
}

export function operatorPublicationEvidence(directory, { requireAcceptanceDigest = false, repositoryFor } = {}) {
  return async request => {
    if (!sha256.test(request.proof.ReceiptSHA256)) return false;
    const root = await lstat(directory);
    if (!root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) !== 0) return false;
    const file = await open(join(directory, request.proof.ReceiptSHA256 + '.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const state = await file.stat();
      if (!state.isFile() || state.uid !== 0 || (state.mode & 0o022) !== 0 || state.size > 4096) return false;
      const expectedEvidenceSHA256 = requireAcceptanceDigest ?
        goalReleaseEvidenceDigest(request.goal, request.proof.CommitSHA, request.pendingProof) : undefined;
      return verifyGoalPublicationReceipt(JSON.parse(await file.readFile('utf8')), { ...request, expectedEvidenceSHA256, repository: await repositoryFor?.(request.goal.ProjectID) });
    } finally { await file.close(); }
  };
}
