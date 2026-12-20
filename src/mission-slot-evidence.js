// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { assessmentStage, assessmentSourceReceipt } from './v3-assessment.js';
import { verifyAssessmentSource, verifyWorkerCommit } from './mission-worker-checkpoint.js';
import { providerNeutralCheckpoint } from './provider-neutral-goal-checkpoint.js';
import { verifyCodexBrokerRequest } from './codex-broker-binding.js';
import { planningSourceReceipt } from './goal-supervisor-receipt.js';

export async function verifySlotEvidence({ repository, manifest, Scope, Binding, Evidence, Request, readBundle, signal }) {
  if (assessmentStage(Request.Stage)) {
    const assessment = Evidence.Assessment;
    if (assessment?.Stage !== Request.Stage || ['GoalID', 'MissionID', 'TaskID', 'ExecutionID'].some(key => Request[key] !== Scope[key]) ||
        (Request.Stage === 'REVIEWING' && assessment.Proof.length && !assessment.Diff)) {
      throw new Error('CODEX_SLOT_VERIFICATION_HOLD');
    }
    await verifyAssessmentSource({ repository, manifest, diff: assessment.Diff, signal });
    return assessmentSourceReceipt(Scope, Binding, assessment);
  }
  if (Request.Stage === 'PLANNING') {
    if (manifest.Version !== 2 || manifest.WritablePaths.length || ['GoalID', 'MissionID', 'TaskID', 'ExecutionID'].some(key => Request[key] !== Scope[key])) {
      throw new Error('CODEX_SLOT_VERIFICATION_HOLD');
    }
    return planningSourceReceipt(Scope, Binding, Evidence.Planning);
  }
  const bundle = await readBundle();
  verifyCodexBrokerRequest({ Action: 'inspect', Scope: bundle.binding }, Scope);
  if (bundle.invocation !== Binding.InvocationID || Request.Stage !== 'RUNNING' ||
      ['GoalID', 'MissionID', 'TaskID', 'ExecutionID'].some(key => Request[key] !== Scope[key])) {
    throw new Error('CODEX_SLOT_VERIFICATION_HOLD');
  }
  const { GitHead, CaptureSHA256 } = Evidence;
  await verifyWorkerCommit({ repository, manifest, binding: Scope, bundle, captureSHA256: CaptureSHA256, commit: GitHead, signal });
  const checkpoint = providerNeutralCheckpoint({ GoalID: Scope.GoalID, MissionID: Scope.MissionID,
    TaskID: Scope.TaskID, ExecutionID: Scope.ExecutionID, ContextSummary: 'Worker commit verified against captured edits',
    GitHead, WorktreeStateSHA256: CaptureSHA256, ArtifactSHA256: [], EvidenceSHA256: [CaptureSHA256],
    BudgetReservationID: 'worker:' + Scope.ExecutionID, Decision: 'Verify locally', NextAction: 'Independent tests and review' });
  return { Status: 'PASS', Observation: { Outcome: 'SUCCESS', MissionID: Scope.MissionID,
    ObservationSHA256: CaptureSHA256, ContextCheckpoint: checkpoint, CheckpointSHA256: checkpoint.SHA256 } };
}
