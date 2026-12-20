// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { CONTRACT_VERSION, createEvidenceManifest, digestOf, normalizeCommitment,
  verifyEvidenceManifest } from './agent-commitment.js';
import { acceptancePlan } from './mission-executor.js';
import { insideWorktree, worktreeState } from './mission-evidence.js';

const exec = promisify(execFile);
const COMMIT = /^[0-9a-f]{40}$/iu;
const EMPTY = '0'.repeat(40);
const contractID = (missionID, taskID, attempt) => `commitment-${digestOf([missionID, taskID, attempt]).slice(0, 32)}`;
const headOf = (mission, task) => task?.BaseCommit ?? mission?.Git?.find((entry) => entry?.TaskID === task?.TaskID)?.HEAD ?? null;

export const dependencyDriftDiagnostics = (state) => state.Tasks.flatMap((task) => {
  const { EvidenceManifest: manifest, VerifiedEvidence: proof } = task;
  if (!manifest || !proof || !Array.isArray(manifest.Commands)) return [];
  const { ManifestSHA256, ...body } = manifest;
  if (proof.ManifestID !== manifest.ManifestID || proof.SHA256 !== ManifestSHA256 || digestOf(body) !== ManifestSHA256 || manifest.MissionID !== state.MissionID ||
      manifest.TaskID !== task.TaskID || manifest.Attempt !== task.Attempt) return [];
  return manifest.Commands.flatMap(({ Name, DependencyLoad: report }) => report?.MissionID === state.MissionID &&
    report.TaskID === task.TaskID && report.ExecutionID === task.ExecutionID && report.Attempt === task.Attempt &&
    report.Test === Name ? [{ TaskID: task.TaskID, Attempt: task.Attempt, ExecutionID: task.ExecutionID, Test: Name,
      AttemptID: report.AttemptID, Scope: report.Scope ?? null, SHA256: report.SHA256,
      ...(report.Status === 'OBSERVED' ? report.Drift ?? { Status: 'UNKNOWN' } : { Status: 'UNKNOWN', Reason: report.Reason }) }] : []);
}).slice(-40);

export const finalReviewBinding = (state, decision) => digestOf({
  MissionID: state.MissionID, ProjectID: state.ProjectID, PromptID: state.PromptID ?? null, Wish: state.Wish,
  Updates: state.ControlUpdates ?? [],
  Tasks: state.Tasks.map(({ TaskID, Attempt, ExecutionID, Status, Acceptance, Commitment, VerifiedEvidence }) => ({
    TaskID, Attempt, ExecutionID, Status, Acceptance, CommitmentID: Commitment?.CommitmentID ?? null,
    ContractSHA256: Commitment?.ContractSHA256 ?? null, EvidenceSHA256: VerifiedEvidence?.SHA256 ?? null
  })),
  Decision: decision
});

export const worktreeHead = async (path) => {
  if (typeof path !== 'string' || path.length === 0) return null;
  const result = await exec('git', ['rev-parse', 'HEAD'], { cwd: path, windowsHide: true, timeout: 5000 })
    .then((value) => value.stdout.trim(), () => null);
  return typeof result === 'string' && COMMIT.test(result) ? result : null;
};

export const deriveCommitment = ({ mission, task, attempt = 1, budgetReservationID,
  billing = 'PAID', baseCommit = null, issuer = 'OWNER' } = {}) => {
  if (!mission?.MissionID) return { Ok: false, Reason: 'MISSION_REQUIRED' };
  if (typeof mission.ProjectID !== 'string' || mission.ProjectID.length === 0) {
    return { Ok: false, Reason: 'PROJECT_SCOPE_UNAVAILABLE' };
  }
  const local = billing === 'LOCAL';
  if (!local && (typeof budgetReservationID !== 'string' || budgetReservationID.length === 0)) {
    return { Ok: false, Reason: 'BUDGET_RESERVATION_REQUIRED' };
  }
  if (billing === 'UNKNOWN') return { Ok: false, Reason: 'BILLING_UNKNOWN' };
  const head = baseCommit ?? headOf(mission, task);
  if (typeof head !== 'string' || !COMMIT.test(head) || head === EMPTY) {
    return { Ok: false, Reason: 'BASE_COMMIT_UNAVAILABLE' };
  }
  let plan;
  try {
    plan = acceptancePlan(task?.Acceptance ?? {},{contract:true});
  } catch (error) {
    return { Ok: false, Reason: 'UNSUPPORTED_ACCEPTANCE', Detail: error.message };
  }
  const artifacts = task?.Acceptance?.artifacts ?? [];
  try {
    return { Ok: true, Commitment: normalizeCommitment({
      Version: CONTRACT_VERSION,
      CommitmentID: contractID(mission.MissionID, task.TaskID, attempt),
      MissionID: mission.MissionID, TaskID: task.TaskID, Attempt: attempt,
      AgentID: task.AssignedProfileID ?? 'worker', Role: 'WORKER',
      Objective: task.Description ?? task.Title ?? task.TaskID, BaseCommit: head,
      Scope: { ProjectID: mission.ProjectID, Worktree: task.GitWorktree ?? null },
      Capabilities: ['read', 'edit', 'test'],
      Constraints: ['FORBID:integrate', 'FORBID:publish', 'FORBID:deploy', 'FORBID:credentials'],
      Deliverables: artifacts.length > 0 ? artifacts : [`task-${task.TaskID}`],
      RequiredEvidence: { Policy: 'independent', Artifacts: artifacts,
        Commands: plan.commands.map((entry) => ({ Name: entry.name,
          Command: [entry.command, ...(entry.args ?? [])].join(' ') })), Reviewer: true },
      Authority: { Issuer: issuer }, BudgetReservationID: budgetReservationID ?? null, Billing: billing,
      CompletionPolicy: { RequireEvidence: true, RequireIntegration: true }, Status: 'PROPOSED'
    }) };
  } catch (error) {
    return { Ok: false, Reason: 'CONTRACT_INVALID', Detail: error.message };
  }
};

export const commitmentAcceptance = ({ contracts, reviewer = { AgentID: 'integrator', Role: 'REVIEWER' },
  headOf: resolver = worktreeHead, testsFor = null, fingerprintOf = null, denials = null,
  inside = null } = {}) =>
  async (task, result, meta = {}) => {
    const deny = async (Reason, detail = {}) => {
      const decision = { Ok: false, Reason, ...detail };
      if (denials) await denials({ MissionID: task?.MissionID ?? null, TaskID: task?.TaskID ?? null,
        Attempt: task?.Attempt ?? null, ExecutionID: task?.ExecutionID ?? null, Reason,
        Code: detail.Code ?? decision.Code ?? null }).catch(() => {});
      return decision;
    };
    const contract = typeof contracts === 'function' ? await contracts(task) : contracts?.get?.(task?.TaskID);
    if (!contract || contract.Version !== CONTRACT_VERSION) return deny('NO_COMMITMENT');
    if (contract.TaskID !== task?.TaskID) return deny('COMMITMENT_TASK_MISMATCH');
    if (reviewer?.AgentID === contract.AgentID) return deny('REVIEWER_NOT_INDEPENDENT');
    if (!['REVIEWER', 'SUPERVISOR', 'OWNER'].includes(reviewer?.Role)) return deny('REVIEWER_UNAUTHORIZED');
    if (contract.Scope?.Worktree && task?.GitWorktree && contract.Scope.Worktree !== task.GitWorktree) {
      return deny('WORKTREE_MISMATCH');
    }
    if (resolver) {
      const head = await resolver(task?.GitWorktree);
      if (head !== null && head !== contract.BaseCommit) return deny('BASE_COMMIT_STALE');
    }
    if (result?.testDebt?.Available === true && result.testDebt.Blocking > 0) {
      return deny('TEST_DEBT_REGRESSION', { Code: `TEST_DEBT_BLOCKING:${result.testDebt.Blocking}` });
    }
    if (result?.code !== 0) return deny('WORKER_EXIT_NONZERO');
    if (!Number.isInteger(task?.Attempt) || task.Attempt !== contract.Attempt) return deny('ATTEMPT_MISMATCH');
    if (typeof task?.ExecutionID !== 'string' || task.ExecutionID.length === 0) return deny('EXECUTION_ID_REQUIRED');
    const resultArtifacts = Object.values(result.artifacts ?? {});
    if (inside) {
      for (const path of resultArtifacts) {
        if (!(await inside(contract.Scope.Worktree, path))) return deny('ARTIFACT_OUTSIDE_WORKTREE');
      }
    }
    if (typeof task?.LogPath !== 'string' || task.LogPath.length === 0) return deny('LOG_REQUIRED');
    const artifactPaths = [...new Set([...resultArtifacts, task.LogPath])];
    let commands;
    try {
      commands = contract.RequiredEvidence.Commands.map((entry) => {
        const code = result.tests?.[entry.Name];
        return Number.isInteger(code) ? { Name: entry.Name, Command: entry.Command, ExitCode: code } : null;
      });
    } catch {
      return deny('EVIDENCE_INCOMPLETE');
    }
    if (commands.some((entry) => entry === null)) return deny('EVIDENCE_INCOMPLETE');
    let trusted = null;
    let worktreeFingerprint = null;
    if (testsFor) {
      trusted = await testsFor({ contract, task, result, meta });
      if ((trusted?.Conflicts ?? []).length > 0) return deny('EVIDENCE_CONFLICT', { Code: trusted.Conflicts[0] });
      if ((trusted?.Untrusted ?? 0) > 0) return deny('EVIDENCE_UNTRUSTED', { Code: `UNTRUSTED_EVENTS:${trusted.Untrusted}` });
      for (const entry of contract.RequiredEvidence.Commands) {
        const recorded = trusted?.Results?.[entry.Name];
        if (!Number.isInteger(recorded)) return deny('EVIDENCE_INCOMPLETE', { Code: `MISSING_JOURNAL:${entry.Name}` });
        if (recorded !== result.tests[entry.Name]) return deny('EVIDENCE_FORGED', { Code: `EXIT_CODE_MISMATCH:${entry.Name}` });
      }
      commands = contract.RequiredEvidence.Commands.map((entry) => ({ Name: entry.Name, Command: entry.Command,
        ExitCode: trusted.Results[entry.Name], DependencyLoad: trusted.DependencyLoads?.get(entry.Name) }));
    }
    if (fingerprintOf) {
      const current = await fingerprintOf(task.GitWorktree);
      if (!current) return deny('WORKTREE_UNAVAILABLE');
      if (current.Complete !== true) return deny('FINGERPRINT_INCOMPLETE');
      if (trusted?.Snapshot?.Complete === false) return deny('FINGERPRINT_INCOMPLETE');
      if (trusted?.Snapshot?.Fingerprint && trusted.Snapshot.Fingerprint !== current.Fingerprint) {
        return deny('WORKTREE_CHANGED');
      }
      if (task.EvidenceFingerprint && task.EvidenceFingerprint !== current.Fingerprint) return deny('WORKTREE_CHANGED');
      worktreeFingerprint = current.Fingerprint;
    }
    let manifest;
    try {
      manifest = await createEvidenceManifest({ commitment: contract, artifacts: artifactPaths, commands, reviewer,
        provenance: { ExecutionID: task.ExecutionID, WorkerID: contract.AgentID, LogRequired: true } },
      { worktreeFingerprint });
    } catch (error) {
      return deny('EVIDENCE_UNREADABLE', { Detail: error.message });
    }
    const report = await verifyEvidenceManifest(manifest, { worktree: contract.Scope.Worktree, expected: {
      MissionID: contract.MissionID, TaskID: contract.TaskID, Attempt: contract.Attempt,
      CodeSHA: contract.BaseCommit, WorktreeFingerprint: worktreeFingerprint,
      ExecutionID: task.ExecutionID,
      RequiredArtifacts: [...contract.RequiredEvidence.Artifacts, task.LogPath],
      RequiredCommands: contract.RequiredEvidence.Commands.map((entry) => entry.Name),
      RequireReviewer: contract.RequiredEvidence.Reviewer, ReviewerID: reviewer.AgentID } });
    if (report.Verdict !== 'PASS') {
      return deny('EVIDENCE_NOT_VERIFIED', { Verification: report, Code: report.Findings[0]?.Code ?? null });
    }
    return { Ok: true, Reason: 'EVIDENCE_VERIFIED', Verification: report, Manifest: manifest };
  };

export const acceptedEvidenceFindings = async (state) => {
  const findings = await Promise.all(state.Tasks.filter((task) => task.VerifiedEvidence || task.Commitment).map(async (task) => {
    const { Commitment: contract, EvidenceManifest: manifest, VerifiedEvidence: proof } = task;
    const Codes = new Set();
    if (!contract?.RequiredEvidence || !proof || !task.GitWorktree || contract.Scope?.ProjectID !== state.ProjectID ||
        contract.Scope.Worktree !== task.GitWorktree || !Array.isArray(contract.RequiredEvidence.Commands)) {
      Codes.add('EVIDENCE_SCOPE_MISMATCH');
    } else {
      const requiredArtifacts = [...contract.RequiredEvidence.Artifacts,
        ...(manifest?.LogRequired === true ? [task.LogPath] : [])];
      const [report, current] = await Promise.all([
        verifyEvidenceManifest(manifest, { worktree: contract.Scope.Worktree, expected: { MissionID: state.MissionID, TaskID: task.TaskID,
          CommitmentID: contract.CommitmentID, Attempt: task.Attempt, CodeSHA: contract.BaseCommit,
          WorktreeFingerprint: proof.WorktreeFingerprint, ExecutionID: task.ExecutionID,
          RequireReviewer: contract.RequiredEvidence.Reviewer, RequiredArtifacts: requiredArtifacts,
          RequiredCommands: contract.RequiredEvidence.Commands.map((entry) => entry.Name) },
        readFile: async (path) => {
          const controllerLog = manifest?.LogRequired === true && path === task.LogPath;
          if (!controllerLog && !await insideWorktree(task.GitWorktree, path)) throw new Error('ARTIFACT_OUTSIDE_WORKTREE');
          return readFile(path);
        } }),
        proof.AcceptedFingerprint ? worktreeState(task.GitWorktree) : null
      ]);
      for (const finding of report.Findings) Codes.add(finding.Code);
      if (proof.ManifestID !== manifest?.ManifestID || proof.SHA256 !== report.ManifestSHA256 || proof.CodeSHA !== manifest?.CodeSHA) {
        Codes.add('CONFLICTING_EVIDENCE_REFERENCE');
      }
      if (proof.AcceptedFingerprint && (current?.Complete !== true ||
          current.HEAD !== proof.AcceptedHead || current.Fingerprint !== proof.AcceptedFingerprint)) {
        Codes.add('ACCEPTED_WORKTREE_CHANGED');
      }
    }
    return { TaskID: task.TaskID, ExecutionID: task.ExecutionID, Codes: [...Codes] };
  }));
  return findings.filter((finding) => finding.Codes.length);
};
