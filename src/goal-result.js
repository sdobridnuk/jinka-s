// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import Ajv from 'ajv';
import { lstat, mkdtemp, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { activityText } from './mission-activity.js';
import { containsCredentialMarker } from './mission-project-memory.js';
import { digestOf, sha256 } from './agent-commitment.js';
import { assessedWorker } from './independent-assessment.js';
import { goalReleaseEvidenceDigest } from './goal-publication-evidence.js';
import { verifyGoalReviewReceipt } from './goal-review-evidence.js';
import { operatorGoalReceiptReader, verifyGoalTestReceipt } from './goal-test-evidence.js';
import { providerNeutralCheckpoint } from './provider-neutral-goal-checkpoint.js';
import { writeSynced } from './mission-durable-io.js';

const string = { type: 'string', maxLength: 1024 };
const optional = { anyOf: [string, { type: 'null' }] };
const hash = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const record = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const statuses = ['SUCCESS', 'PARTIAL', 'FAILED', 'BLOCKED', 'WAITING_QUOTA', 'UNKNOWN', 'CANCELLED'];
export const goalResultSchema = record({
  Version: { const: 1 }, Status: { enum: statuses }, GoalID: string, ProjectID: string, MissionID: optional,
  Request: string, Reason: optional, CreatedAt: optional, CompletedAt: optional, RegistrationSHA256: optional,
  SourceSHA: optional, ResultSHA: optional, WorkerExecutionID: optional, ArtifactSHA256: optional,
  CheckpointSHA256: optional, EvidenceSHA256: optional, Provenance: string, ModelID: optional,
  Criteria: { type: 'array', items: record({ ID: string, Kind: string, Description: string,
    State: { enum: ['VERIFIED', 'UNKNOWN'] }, ReceiptSHA256: optional, ExecutionID: optional,
    ExecutorID: optional, Environment: optional, ExitCode: { enum: [0, null] }, OutputSHA256: optional }) },
  SHA256: hash
});
const validate = new Ajv().compile(goalResultSchema);
const clean = value => {
  const text = activityText(value);
  return containsCredentialMarker(text) ? '[redacted]' : text.slice(0, 1024);
};
const maybe = value => value == null ? null : clean(value);
const cell = value => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(clean(value)) ? clean(value) : clean(value).replace(/[&<>\\|*_~\x60[\]()!#@]/g, ch => '&#' + ch.charCodeAt(0) + ';')
  .replace(/:/g, '&#58;');
const check = ok => { if (!ok) throw new Error('GOAL_RESULT_UNVERIFIED'); };

function outcome(state, verified, complete) {
  if (state === 'COMPLETED') return complete ? 'SUCCESS' : verified ? 'PARTIAL' : 'UNKNOWN';
  if (['FAILED', 'BLOCKED', 'WAITING_QUOTA', 'CANCELLED'].includes(state)) return state;
  if (['HOLD', 'PAUSED', 'WAITING_OWNER', 'WAITING_PROVIDER', 'WAITING_DEPENDENCY'].includes(state)) return 'BLOCKED';
  return verified && ['VERIFYING', 'REVIEWING', 'READY'].includes(state) ? 'PARTIAL' : 'UNKNOWN';
}

// Only the registered Goal and independently persisted operator records are inputs.
// The synthetic namespace cannot contribute positive evidence to a product Goal.
export async function goalResult(goal, receiptSource) {
  goal = structuredClone(goal);
  const synthetic = goal.ProjectID === 'v3-independent-fixture';
  const expected = synthetic ? 'SYNTHETIC_QUALIFICATION' : 'INDEPENDENT_EXECUTOR';
  const receipts = synthetic && typeof receiptSource === 'string' ? operatorGoalReceiptReader(receiptSource) :
    typeof receiptSource === 'function' ? receiptSource : null;
  const criteria = goal.AcceptanceCriteria ?? [];
  const verified = new Map();
  let worker, checkpoint, evidence;
  try {
    const current = providerNeutralCheckpoint(goal.ContextCheckpoint.State);
    check(current.SHA256 === goal.ContextCheckpoint.SHA256 && current.SHA256 === goal.LastCheckpoint.SHA256 &&
      current.State.ExecutionID === goal.LastCheckpoint.ExecutionID && goal.CompletedExecutions.includes(current.State.ExecutionID) &&
      current.State.GoalID === goal.GoalID && !goal.Lease && !goal.PendingObservation);
    const sealed = assessedWorker(goal);
    check(current.State.MissionID === sealed.MissionID && goal.MissionIDs.includes(sealed.MissionID));
    worker = sealed;
    checkpoint = current.SHA256;
    evidence = goalReleaseEvidenceDigest(goal, sealed.ResultSHA);
  } catch { worker = null; }
  for (const kind of ['TEST', 'REVIEW']) {
    for (const criterion of criteria.filter(c => c.Kind === kind && worker)) {
      try {
        const proofs = goal.Evidence.filter(p => p.Kind === kind && p.CriterionID === criterion.ID);
        check(proofs.length === 1);
        const [proof] = proofs;
        const r = await receipts?.(kind, proof.ReceiptSHA256);
        check(r?.Version === 1 && r.Provenance === expected && r.CommitSHA === worker.ResultSHA &&
          goal.CompletedExecutions.includes(r.ExecutionID) && goal.MissionTaskReceipts.some(row =>
            row.ExecutionID === r.ExecutionID && row.PlanSHA256 === r.PlanSHA256 && row.TaskID === r.TaskID));
        const event = type => goal.History.find(e => e.ExecutionID === r.ExecutionID && e.Type === type)?.At;
        const Lease = { TaskID: r.TaskID, ExecutionID: r.ExecutionID, AdmissionSHA256: r.AdmissionSHA256,
          PlanSHA256: r.PlanSHA256, StartedAt: event('CLAIMED') };
        const historical = { ...goal, Stage: kind === 'TEST' ? 'VERIFYING' : 'REVIEWING', Lease };
        const context = { goal: historical, missionID: worker.MissionID, proof, checkpoint: goal.ContextCheckpoint,
          now: Date.parse(event('RECONCILED') ?? event('RESTORED_RECONCILED')) };
        if (kind === 'TEST') check(verifyGoalTestReceipt(r, context));
        else {
          check(verifyGoalReviewReceipt(r, context));
          for (const id of r.TestReceipts) check([...verified.values()].some(t => t.Status === 'INDEPENDENT_TEST_PASS' &&
            t.SHA256 === id && t.Run.InvocationID !== r.Run.InvocationID && t.Run.ExecutorID !== r.ReviewerID));
        }
        verified.set(criterion.ID, r);
      } catch { /* Missing or untrusted evidence is unknown. */ }
    }
  }
  const complete = !!evidence && verified.size === criteria.length && !goal.StopRequested &&
    Date.parse(goal.CompletedAt) < Date.parse(goal.Deadline);
  const body = { Version: 1, Status: outcome(goal.CurrentStatus, verified.size, complete),
    GoalID: clean(goal.GoalID), ProjectID: clean(goal.ProjectID), MissionID: maybe(worker?.MissionID ?? goal.MissionIDs?.at(-1)),
    Request: clean(goal.Title), Reason: maybe(goal.BlockedReason), CreatedAt: maybe(goal.CreatedAt), CompletedAt: maybe(goal.CompletedAt),
    RegistrationSHA256: maybe(goal.RegistrationSHA256), SourceSHA: maybe(worker?.SourceSHA), ResultSHA: maybe(worker?.ResultSHA),
    WorkerExecutionID: maybe(worker?.ExecutionID), ArtifactSHA256: maybe(worker?.ArtifactSHA256),
    CheckpointSHA256: maybe(checkpoint), EvidenceSHA256: complete ? evidence : null,
    Provenance: verified.size ? expected : 'UNVERIFIED', ModelID: null,
    Criteria: criteria.map(c => {
      const row = verified.get(c.ID);
      return { ID: clean(c.ID), Kind: clean(c.Kind), Description: clean(c.Description), State: row ? 'VERIFIED' : 'UNKNOWN',
        ReceiptSHA256: row?.SHA256 ?? null, ExecutionID: maybe(row?.ExecutionID), ExecutorID: maybe(row?.Run.ExecutorID),
        Environment: maybe(row?.Run.Environment), ExitCode: row?.Run.ExitCode ?? null, OutputSHA256: row?.Run.OutputSHA256 ?? null };
    }) };
  const result = { ...body, SHA256: digestOf(body) };
  check(validate(result));
  return result;
}

export function renderGoalResult(result) {
  const { SHA256, ...body } = result;
  check(validate(result) && digestOf(body) === SHA256);
  const rows = ['# ' + result.Status + ' · ' + cell(result.GoalID), '', '**' + cell(result.Provenance) + '**', '',
    cell(result.Request), ''];
  if (result.Reason) rows.push('**Reason** · ' + cell(result.Reason), '');
  rows.push('## Acceptance', '', '| Criterion | Expected | State | Executor | Exit | Receipt SHA-256 |',
    '|---|---|---|---|---:|---|');
  for (const c of result.Criteria) rows.push('| ' + [c.Kind + ' / ' + c.ID, c.Description, c.State,
    c.ExecutorID, c.ExitCode, c.ReceiptSHA256].map(v => cell(v ?? '—')).join(' | ') + ' |');
  rows.push('', '## Checkpoint', '');
  for (const key of ['ProjectID', 'MissionID', 'CreatedAt', 'CompletedAt', 'SourceSHA', 'ResultSHA', 'WorkerExecutionID',
    'ArtifactSHA256', 'CheckpointSHA256', 'EvidenceSHA256', 'SHA256']) {
    if (result[key]) rows.push('- **' + key + '** · ' + cell(result[key]));
  }
  return rows.join('\n') + '\n';
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const dir = await open(path, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

export async function exportGoalResult(goal, root, receiptSource, expectedSHA256) {
  const report = await goalResult(goal, receiptSource);
  if (expectedSHA256 !== undefined) check(report.SHA256 === expectedSHA256);
  const files = { 'result.json': JSON.stringify(report, null, 2) + '\n', 'result.md': renderGoalResult(report) };
  root = resolve(root);
  check(await realpath(root) === root && (await lstat(root)).isDirectory());
  const destination = join(root, report.SHA256);
  const temp = await mkdtemp(join(root, '.result-'));
  try {
    for (const [name, data] of Object.entries(files)) await writeSynced(join(temp, name), data, 'wx');
    await syncDirectory(temp);
    try { await rename(temp, destination); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      check((await lstat(destination)).isDirectory() && await realpath(destination) === destination);
      for (const [name, data] of Object.entries(files)) {
        const path = join(destination, name);
        const stat = await lstat(path);
        check(stat.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(data) && await readFile(path, 'utf8') === data);
      }
    }
    await syncDirectory(root);
  } finally { await rm(temp, { recursive: true, force: true }); }
  return { directory: destination, report, digests: { Markdown: sha256(files['result.md']), JSON: sha256(files['result.json']) } };
}
