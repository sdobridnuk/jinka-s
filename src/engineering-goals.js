// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { validWorkerResult } from './independent-assessment.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { renameRetrying, writeSynced } from './mission-durable-io.js';
import { bindGoalMissionPlan, goalCriterionStage, nextGoalMissionTask } from './engineering-goal-plan.js';
import { providerNeutralCheckpoint } from './provider-neutral-goal-checkpoint.js';
import { missionLock } from './mission-lock.js';

const key = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const sha = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const controllerSnapshotMaxBytes = 3 * 1024 * 1024;
const registryMaxGoals = 1000;
const scopedSnapshotMaxGoals = 100;
const noProgressLimit = 3;
const states = new Set(['DRAFT', 'READY', 'PLANNING', 'RUNNING', 'VERIFYING', 'REVIEWING', 'WAITING_DEPENDENCY',
  'WAITING_QUOTA', 'WAITING_PROVIDER', 'WAITING_OWNER', 'PAUSED', 'BLOCKED', 'COMPLETED', 'FAILED', 'CANCELLED']);
const terminal = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const workStates = new Set(['PLANNING', 'RUNNING', 'VERIFYING', 'REVIEWING']);
const priorities = ['P0', 'P1', 'P2', 'P3'];
const criteriaKinds = new Set(['TEST', 'REVIEW', 'GITHUB_CHECKPOINT']);
const allowedPolicy = Object.freeze({ PaidAPIBudgetUSD: '0.00', PaidAPIFallback: false,
  SubscriptionOnly: true, PurchasedCredits: false, ConcurrentExecutions: 1 });
const quotaPolicy = Object.freeze({ WeeklyOwnerReservePercent: 25, Unknown: 'HOLD' });
const modes = new Set(['NATIVE_GOAL', 'AGENT_SESSION', 'MANAGED_LOOP', 'DETERMINISTIC']);
const sessionKey = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const stageNext = Object.freeze({ PLANNING: 'RUNNING', RUNNING: 'VERIFYING', VERIFYING: 'REVIEWING', REVIEWING: 'REVIEWING' });
const holdReasons = new Set(['WAITING_PROVIDER', 'WAITING_OWNER', 'WAITING_QUOTA']);
const evidenceHoldReasons = new Set(['GOAL_PUBLICATION_UNVERIFIED', 'GOAL_TEST_EVIDENCE_UNVERIFIED',
  'GOAL_REVIEW_EVIDENCE_UNVERIFIED']);
const stagedHoldReasons = new Set(['GOAL_BUDGET_SETTLEMENT_UNVERIFIED', ...evidenceHoldReasons]);
const pendingNativeMirror = goal => !goal.NativeGoalMirrorImported &&
  ['PREPARED', 'CLEAR_PENDING'].includes(goal.NativeGoalMirror?.State);
const github = /^https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\/(?:pull\/[1-9][0-9]{0,10}|commit\/[a-f0-9]{40})$/u;
const fail = message => { throw new Error(message); };
const matches = (value, grammar) => typeof value === 'string' && grammar.test(value);
const bounded = (value, size) => typeof value === 'string' && value.trim().length > 0 && value.length <= size;
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const fits = (value, names) => record(value) && Object.keys(value).every(key => names.includes(key));
const onlyUnique = values => new Set(values).size === values.length;
const editorSubmission = row => fits(row, ['SnapshotSHA256', 'RevisionSHA256', 'Revision', 'Supervisor', 'Worker']) &&
  [row.SnapshotSHA256, row.RevisionSHA256, row.Supervisor, row.Worker].every(value => matches(value, sha)) &&
  Number.isSafeInteger(row.Revision) && row.Revision > 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const backlogOrigin = input => fits(input, ['ItemID', 'FindingSHA256', 'ReproductionSHA256']) &&
  [input.ItemID, input.FindingSHA256, input.ReproductionSHA256].every(value => matches(value, sha)) &&
  input.FindingSHA256 !== input.ReproductionSHA256;
const sort = (left, right) => priorities.indexOf(left.Priority) - priorities.indexOf(right.Priority) ||
  left.CreatedAt.localeCompare(right.CreatedAt) || left.GoalID.localeCompare(right.GoalID);
const startable = goal => !goal.Lease && !terminal.has(goal.CurrentStatus) && goal.CurrentStatus !== 'PAUSED' &&
  goal.CurrentStatus !== 'BLOCKED' && goal.CurrentStatus !== 'DRAFT';

function normalize(input, now) {
  if (!fits(input, ['GoalID', 'ParentGoalID', 'ProjectID', 'Title', 'Objective', 'Owner', 'Priority',
    'Deadline', 'TimeZone', 'AcceptanceCriteria', 'Constraints', 'Dependencies', 'EditorSubmission']) ||
    input.EditorSubmission !== undefined && !editorSubmission(input.EditorSubmission) ||
    ![input.GoalID, input.ProjectID, input.Owner].every(value => matches(value, key)) ||
    input.ParentGoalID != null && !matches(input.ParentGoalID, key) ||
    !bounded(input.Title, 160) || !bounded(input.Objective, 8000) || !priorities.includes(input.Priority) ||
    typeof input.Deadline !== 'string' || !Number.isFinite(Date.parse(input.Deadline)) ||
    !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(input.Deadline) ||
    !bounded(input.TimeZone, 80) ||
    !Array.isArray(input.Constraints) || input.Constraints.length > 16 || !input.Constraints.every(value => bounded(value, 500)) ||
    !Array.isArray(input.Dependencies) || input.Dependencies.length > 16 ||
    !onlyUnique(input.Dependencies) || !input.Dependencies.every(value => matches(value, key)) ||
    !Array.isArray(input.AcceptanceCriteria) || !input.AcceptanceCriteria.length || input.AcceptanceCriteria.length > 16 ||
    !input.AcceptanceCriteria.every(value => fits(value, ['ID', 'Kind', 'Description']) && matches(value.ID, key) &&
      criteriaKinds.has(value.Kind) && bounded(value.Description, 500)) ||
    !onlyUnique(input.AcceptanceCriteria.map(row => row.ID))) fail('GOAL_REGISTRATION_INVALID');
  try { new Intl.DateTimeFormat('ru-RU', { timeZone: input.TimeZone }); }
  catch { fail('GOAL_TIME_ZONE_INVALID'); }
  return {
    GoalID: input.GoalID, ProjectID: input.ProjectID, Owner: input.Owner, ParentGoalID: input.ParentGoalID ?? null,
    Title: input.Title.trim(), Objective: input.Objective.trim(), Priority: input.Priority, Deadline: new Date(input.Deadline).toISOString(),
    TimeZone: input.TimeZone, AcceptanceCriteria: input.AcceptanceCriteria.map(row => ({
      ID: row.ID, Kind: row.Kind, Description: row.Description.trim()
    })), Constraints: input.Constraints.map(text => text.trim()), Dependencies: [...input.Dependencies].sort(),
    CreatedAt: new Date(now).toISOString(),
    ...(input.EditorSubmission && { EditorSubmission: {
      SnapshotSHA256: input.EditorSubmission.SnapshotSHA256, RevisionSHA256: input.EditorSubmission.RevisionSHA256,
      Revision: input.EditorSubmission.Revision, Supervisor: input.EditorSubmission.Supervisor, Worker: input.EditorSubmission.Worker
    } })
  };
}

function checkLinks(goals, specification) {
  const edges = row => [row.ParentGoalID, ...row.Dependencies].filter(Boolean);
  const stack = edges(specification).map(id => ({ id, depth: 1 }));
  const visited = new Map();
  while (stack.length) {
    const { id, depth } = stack.pop();
    if (id === specification.GoalID) fail('GOAL_DEPENDENCY_CYCLE');
    if (depth > 8) fail('GOAL_DECOMPOSITION_LIMIT');
    if ((visited.get(id) ?? 0) >= depth) continue;
    const linked = goals.get(id);
    if (!linked) fail('GOAL_DEPENDENCY_NOT_FOUND');
    visited.set(id, depth);
    for (const next of edges(linked)) stack.push({ id: next, depth: depth + 1 });
  }
}

function evidenceFor(goal, proof) {
  if (!Array.isArray(proof) || proof.length > goal.AcceptanceCriteria.length ||
      !onlyUnique(proof.map(row => row?.CriterionID))) fail('GOAL_EVIDENCE_INVALID');
  for (const row of proof) {
    const acceptance = goal.AcceptanceCriteria.find(criterion => criterion.ID === row?.CriterionID);
    if (!fits(row, ['CriterionID', 'Kind', 'ReceiptSHA256', 'GitHubURL', 'CommitSHA']) ||
        !acceptance || row.Kind !== acceptance.Kind || !matches(row.ReceiptSHA256, sha) ||
        !matches(row.CommitSHA, commit) ||
        (row.Kind === 'GITHUB_CHECKPOINT' ? !matches(row.GitHubURL, github) : row.GitHubURL !== undefined)) fail('GOAL_EVIDENCE_INVALID');
  }
  return proof;
}

export function verifyGoalSnapshot(snapshot) {
  if (!fits(snapshot, ['Version', 'CreatedAt', 'Goals', 'SHA256']) || snapshot.Version !== 1 ||
      !Number.isFinite(Date.parse(snapshot.CreatedAt)) || !Array.isArray(snapshot.Goals) ||
      snapshot.Goals.length > registryMaxGoals ||
      !matches(snapshot.SHA256, sha) || digest({ Version: snapshot.Version, CreatedAt: snapshot.CreatedAt, Goals: snapshot.Goals }) !== snapshot.SHA256) {
    fail('GOAL_SNAPSHOT_INVALID');
  }
  const graph = new Map();
  for (const goal of snapshot.Goals) {
    if (!matches(goal?.GoalID, key) || graph.has(goal.GoalID) || !states.has(goal.CurrentStatus) ||
        !Array.isArray(goal.History) || goal.Revision !== goal.History.at(-1)?.Revision || !Array.isArray(goal.Dependencies) ||
        goal.Dependencies.some(id => !matches(id, key)) || !matches(goal.RegistrationSHA256, sha) ||
        goal.ParentGoalID != null && !matches(goal.ParentGoalID, key) ||
        goal.BacklogOrigin != null && !backlogOrigin(goal.BacklogOrigin) ||
        goal.EditorSubmission !== undefined && !editorSubmission(goal.EditorSubmission)) fail('GOAL_SNAPSHOT_RECORD_INVALID');
    graph.set(goal.GoalID, goal);
  }
  for (const goal of graph.values()) checkLinks(graph, goal);
  return graph;
}

export async function restoreGoalSnapshot(directory, snapshot) {
  const graph = verifyGoalSnapshot(snapshot);
  await mkdir(directory, { mode: 0o700 });
  for (const row of graph.values()) {
    const restored = { ...row, ...(row.Lease ? { RecoveryReviewRequired: true, RecoverySnapshotSHA256: snapshot.SHA256 } : {}),
      ...(row.NativeGoalMirror ? { NativeGoalMirrorImported: true } : {}),
      ...(row.CurrentStatus === 'COMPLETED' && row.BacklogOrigin ? { BacklogDeliveryImported: true } : {}) };
    await writeSynced(join(directory, row.GoalID + '.json'), JSON.stringify(restored) + '\n', 'wx');
  }
  if (process.platform !== 'win32') {
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  return { Status: 'RESTORED_ISOLATED', Goals: graph.size, SHA256: snapshot.SHA256 };
}

export function engineeringGoals(directory, {
  project, now = Date.now, verifySettlement, verifyReservation, verifyPublication, verifyTestEvidence, verifyReviewEvidence,
  verifyRestoredCheckpoint, verifyNoSendRecovery, verifyNoProgressRecovery, verifyOwnerRetry, verifyTerminatedRecovery,
  nativeMetadataStore, stageActivation,
  getBacklogSource, resolveBacklogGoal
}) {
  let pending = Promise.resolve();
  let backlogDelivery;
  const pausedReview = Symbol('paused-review');
  const filename = id => {
    if (!matches(id, key)) fail('GOAL_ID_INVALID');
    return join(directory, id + '.json');
  };
  const read = async id => {
    const row = await readFile(filename(id), 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (row && (row.GoalID !== id || !states.has(row.CurrentStatus) || !Array.isArray(row.History))) fail('GOAL_RECORD_CORRUPT');
    return row;
  };
  const all = async () => {
    const entries = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const ids = entries.filter(name => name.endsWith('.json') && matches(name.slice(0, -5), key));
    if (ids.length > registryMaxGoals) fail('GOAL_REGISTRY_LIMIT');
    const rows = new Map();
    for (const name of ids) {
      const row = await read(name.slice(0, -5));
      if (row) rows.set(row.GoalID, row);
    }
    return rows;
  };
  const lock = missionLock(directory, '.registry-owner');
  const acquireRegistry = async () => {
    const deadline = performance.now() + 5000;
    for (;;) {
      try { return await lock.acquire(); }
      catch (error) {
        if (!['MISSION_OWNED', 'MISSION_LOCK_INITIALIZING'].includes(error.code) ||
            error.ownerPID === process.pid || performance.now() >= deadline) throw error;
        await delay(25);
      }
    }
  };
  const serialize = handler => {
    const result = pending.then(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const unlock = await acquireRegistry();
      try { return await handler(); } finally { await unlock(); }
    });
    pending = result.catch(() => {});
    return result;
  };
  const save = async (goal, type, change, reason = null) => {
    const at = new Date(now()).toISOString();
    const update = { ...goal, ...change, Revision: goal.Revision + 1, UpdatedAt: at };
    update.History = [...goal.History, { Revision: update.Revision, At: at, Type: type,
      Status: update.CurrentStatus, Reason: reason, ExecutionID: update.Lease?.ExecutionID ?? goal.Lease?.ExecutionID ?? null }];
    const path = filename(goal.GoalID);
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      await writeSynced(temporary, JSON.stringify(update) + '\n', 'wx');
      await renameRetrying(temporary, path);
      if (process.platform !== 'win32') {
        const handle = await open(directory, 'r');
        try { await handle.sync(); } finally { await handle.close(); }
      }
    } finally { await rm(temporary, { force: true }); }
    return update;
  };
  const requireGoal = async id => await read(id) ?? fail('GOAL_NOT_FOUND');
  const eventHold = async (goal, state, reason) => {
    if (goal.CurrentStatus === state && goal.BlockedReason === reason) return goal;
    return save(goal, 'HOLD', { CurrentStatus: state, BlockedReason: reason }, reason);
  };
  const checkDeadline = goal => now() >= Date.parse(goal.Deadline);
  const checkBacklogSource = async goal => {
    if (!goal.BacklogOrigin) return true;
    if (!backlogOrigin(goal.BacklogOrigin)) return false;
    return Boolean(await Promise.resolve().then(() => getBacklogSource?.(goal.ProjectID, goal.BacklogOrigin)).catch(() => null));
  };
  const isUndispatched = goal => Number.isSafeInteger(goal.Lease?.AdmissionExpiresAt) &&
    !goal.Lease.DispatchAuthorizedAt && !goal.PendingObservation && !goal.RecoveryReviewRequired;
  const dispatchExpired = goal => checkDeadline(goal) || goal.Lease.AdmissionExpiresAt <= now();
  // Both checks run under the existing cross-process Registry lock. No
  // network call or new reservation is allowed from this read-only hook.
  const activationValid = async (goal, pin) => {
    if (!matches(pin?.SHA256, sha) || pin.Revision !== goal.Revision - (goal.Lease ? 1 : 0)) return false;
    try { return await stageActivation.verify(goal, pin, AbortSignal.timeout(2000)) === true; }
    catch { return false; }
  };
  const endUndispatched = async (goal, readyReason) => {
    const expired = checkDeadline(goal);
    const reason = goal.StopRequested ? goal.BlockedReason : expired ? 'GOAL_DEADLINE_ELAPSED' : readyReason;
    const retry = goal.OwnerRetry?.ExecutionID === goal.Lease.ExecutionID;
    return save(goal, 'STOPPED_BEFORE_DISPATCH', {
      CurrentStatus: goal.StopRequested ?? (retry ? 'BLOCKED' : expired ? 'PAUSED' : readyReason === 'GOAL_BACKLOG_SOURCE_NOT_READY' ?
        'WAITING_DEPENDENCY' : 'WAITING_PROVIDER'), BlockedReason: reason,
      Lease: null, NextAction: null, StopRequested: null, StopReason: null, RecoveryReviewRequired: false,
      Progress: { ...goal.Progress, Iterations: goal.Progress.Iterations - (retry ? 0 : 1) }
    }, reason);
  };
  const pendingObservation = (goal, restored = false) => {
    if (!goal.PendingObservation || goal.RecoveryReviewRequired && !restored || !goal.Lease) return null;
    const { SHA256, ...entry } = goal.PendingObservation;
    return matches(SHA256, sha) && digest(entry) === SHA256 && entry.GoalID === goal.GoalID && record(entry.Lease) &&
      digest(entry.Lease) === digest(goal.Lease) ? entry.Observation : null;
  };
  const settlementConfirmed = async (goal, checkpoint) => {
    if (!goal.Lease.AdapterID && !verifySettlement) return true;
    if (!checkpoint) return false;
    return await Promise.resolve().then(() => verifySettlement?.({ goal, checkpoint: checkpoint.State })).catch(() => false) === true;
  };
  const holdsExecutionSlot = async goal => {
    if (!goal.Lease) return false;
    if (goal.CurrentStatus !== 'BLOCKED' || !evidenceHoldReasons.has(goal.BlockedReason)) return true;
    const observation = pendingObservation(goal);
    return !observation || !await settlementConfirmed(goal, observation.ContextCheckpoint);
  };
  const reconcile = async (id, executionID, observed, { stageOnly = false, prepare = false, restored = false } = {}) => {
    const goal = await requireGoal(id);
    if (goal.CompletedExecutions.includes(executionID)) return goal;
    if (goal.Lease?.ExecutionID !== executionID || !matches(executionID, key)) fail('GOAL_EXECUTION_SCOPE');
    if (goal.Lease.AdmissionExpiresAt != null && !goal.Lease.DispatchAuthorizedAt) fail('GOAL_DISPATCH_NOT_AUTHORIZED');
    if (goal.RecoveryReviewRequired && !restored) fail('GOAL_RESTORED_RECONCILIATION_REQUIRED');
    if (!fits(observed, ['Outcome', 'ObservationSHA256', 'CheckpointSHA256', 'WorkerResult', 'Assessment', 'Proof', 'MissionID', 'CodexThreadID', 'AgentSession', 'ContextCheckpoint', 'Plan']) ||
        !['SUCCESS', 'NO_PROGRESS', 'REPAIR_REQUIRED', 'FAILED', 'INTERRUPTED'].includes(observed.Outcome) ||
        !matches(observed.ObservationSHA256, sha) || !matches(observed.CheckpointSHA256, sha) ||
        observed.MissionID != null && !matches(observed.MissionID, key) ||
        observed.CodexThreadID != null && !matches(observed.CodexThreadID, key)) fail('GOAL_OBSERVATION_INVALID');
    const observation = { GoalID: id, Lease: goal.Lease, Observation: observed };
    const pendingResult = goal.PendingObservation;
    if (pendingResult && pendingResult.SHA256 !== digest(observation)) fail('GOAL_PENDING_OBSERVATION_MISMATCH');
    if (observed.Plan !== undefined && (goal.Stage !== 'PLANNING' || observed.Outcome !== 'SUCCESS')) {
      fail('GOAL_MISSION_PLAN_STAGE_INVALID');
    }
    if (goal.Stage === 'PLANNING' && observed.Outcome === 'SUCCESS' && observed.Plan === undefined &&
        (goal.MissionPlan?.Binding || goal.Lease.AdapterID && goal.Lease.Mode !== 'DETERMINISTIC')) fail('GOAL_MISSION_PLAN_REQUIRED');
    const MissionPlan = observed.Plan === undefined ? goal.MissionPlan ?? null : bindGoalMissionPlan(goal, observed.Plan);
    if (observed.Plan !== undefined && MissionPlan.PlanSHA256 === goal.MissionPlan?.PlanSHA256) {
      fail('GOAL_MISSION_REPLAN_UNCHANGED');
    }
    const selectedTask = goal.Lease.TaskID != null ? nextGoalMissionTask(MissionPlan, goal.MissionTaskReceipts) : null;
    if (goal.Lease.TaskID != null && (!selectedTask || selectedTask.TaskID !== goal.Lease.TaskID ||
        selectedTask.Stage !== goal.Stage || goal.Lease.PlanSHA256 !== MissionPlan.PlanSHA256)) fail('GOAL_MISSION_TASK_SCOPE');
    const session = observed.AgentSession;
    if (session != null && (!fits(session, ['AdapterID', 'Mode', 'SessionID']) ||
        !matches(session.SessionID, sessionKey) || session.AdapterID !== goal.Lease.AdapterID || session.Mode !== goal.Lease.Mode)) {
      fail('GOAL_ADAPTER_SESSION_SCOPE');
    }
    let ContextCheckpoint = goal.ContextCheckpoint ?? null;
    if (observed.ContextCheckpoint != null) {
      const neutral = providerNeutralCheckpoint(observed.ContextCheckpoint.State);
      if (neutral.SHA256 !== observed.ContextCheckpoint.SHA256 || neutral.SHA256 !== observed.CheckpointSHA256 ||
          neutral.State.GoalID !== id || neutral.State.ExecutionID !== executionID ||
          neutral.State.MissionID !== observed.MissionID) fail('GOAL_NEUTRAL_CHECKPOINT_SCOPE');
      ContextCheckpoint = neutral;
    }
    if (selectedTask && (!observed.ContextCheckpoint || ContextCheckpoint.State.TaskID !== selectedTask.TaskID)) {
      fail('GOAL_MISSION_TASK_CHECKPOINT_SCOPE');
    }
    const AgentSessions = [...(goal.AgentSessions ?? [])];
    if (session && !AgentSessions.some(entry => entry.AdapterID === session.AdapterID && entry.SessionID === session.SessionID)) {
      AgentSessions.push(session);
    }
    if (observed.WorkerResult && !validWorkerResult(goal, observed.WorkerResult, observed.ContextCheckpoint)) {
      fail('GOAL_WORKER_RESULT_SCOPE');
    }
    const verifiedCheckpoint = observed.ContextCheckpoint ? ContextCheckpoint.State : null;
    const evidenceStage = goal.Stage === 'VERIFYING' || goal.Stage === 'REVIEWING';
    const proof = evidenceFor(goal, observed.Proof ?? []);
    if (proof.length && (!evidenceStage || observed.Outcome !== 'SUCCESS' ||
        proof.some(row => row.Kind !== 'TEST' && goal.Stage !== 'REVIEWING'))) fail('GOAL_EVIDENCE_STAGE_INVALID');
    if (selectedTask && proof.some(row => !selectedTask.CriterionIDs.includes(row.CriterionID))) {
      fail('GOAL_MISSION_TASK_EVIDENCE_SCOPE');
    }
    if (selectedTask && observed.Outcome === 'SUCCESS' && goal.AcceptanceCriteria.some(criterion =>
      goalCriterionStage(criterion) === goal.Stage && selectedTask.CriterionIDs.includes(criterion.ID) &&
      !proof.some(row => row.CriterionID === criterion.ID))) fail('GOAL_MISSION_TASK_EVIDENCE_REQUIRED');
    if (proof.length || evidenceStage && observed.Outcome === 'SUCCESS' && verifiedCheckpoint) {
      const candidate = verifiedCheckpoint?.GitHead ?? proof[0].CommitSHA;
      if ([...proof, ...goal.Evidence].some(row => row.CommitSHA !== candidate)) fail('GOAL_EVIDENCE_CHECKPOINT_MISMATCH');
      const prior = goal.ContextCheckpoint?.State;
      if (verifiedCheckpoint && prior) {
        if (prior.GitHead !== candidate) fail('GOAL_EVIDENCE_CHECKPOINT_MISMATCH');
        if (prior.WorktreeStateSHA256 !== verifiedCheckpoint.WorktreeStateSHA256) fail('GOAL_EVIDENCE_WORKTREE_MISMATCH');
      }
    }
    for (const row of proof) {
      const check = row.Kind === 'TEST' ? verifyTestEvidence : row.Kind === 'REVIEW' ? verifyReviewEvidence : null;
      if (!check) continue;
      const confirmed = await Promise.resolve().then(() => check({
        goal, missionID: observed.MissionID, proof: row, checkpoint: observed.ContextCheckpoint
      })).catch(() => false);
      if (confirmed !== true) fail('GOAL_' + row.Kind + '_EVIDENCE_UNVERIFIED');
    }
    if (prepare) {
      if (!goal.Lease.AdapterID || !goal.Lease.DispatchAuthorizedAt || !observed.ContextCheckpoint ||
          typeof verifyReservation !== 'function' || typeof verifySettlement !== 'function' ||
          await verifyReservation({ goal, checkpoint: ContextCheckpoint.State }) !== true) fail('GOAL_BUDGET_RESERVATION_UNVERIFIED');
    } else if (!await settlementConfirmed(goal, observed.ContextCheckpoint ? ContextCheckpoint : null)) {
      fail('GOAL_BUDGET_SETTLEMENT_UNVERIFIED');
    }
    if (stageOnly || prepare) {
      if (pendingResult) return goal;
      if (Buffer.byteLength(JSON.stringify(observation)) > 128 * 1024) fail('GOAL_OBSERVATION_SIZE_LIMIT');
      return save(goal, prepare ? 'OBSERVATION_PREPARED' : 'OBSERVATION_STAGED',
        { PendingObservation: { ...observation, SHA256: digest(observation) } });
    }
    if (goal.Lease.AdapterID || verifyPublication) {
      for (const row of proof.filter(entry => entry.Kind === 'GITHUB_CHECKPOINT')) {
        const confirmed = await Promise.resolve().then(() =>
          verifyPublication?.({ goal, missionID: observed.MissionID, proof: row, pendingProof: proof })).catch(() => false);
        if (confirmed !== true) fail('GOAL_PUBLICATION_UNVERIFIED');
      }
    }
    const evidence = new Map(goal.Evidence.map(row => [row.CriterionID, row]));
    if (observed.Outcome === 'REPAIR_REQUIRED') evidence.clear();
    for (const row of proof) evidence.set(row.CriterionID, row);
    const Evidence = [...evidence.values()];
    const seen = goal.SeenObservations ?? [];
    const workIdentity = verifiedCheckpoint ? digest([verifiedCheckpoint.GitHead, verifiedCheckpoint.WorktreeStateSHA256,
      [...new Set(verifiedCheckpoint.ArtifactSHA256)].sort()]) : observed.ObservationSHA256;
    const repair = observed.Outcome === 'REPAIR_REQUIRED';
    const taskIdentity = selectedTask && !repair ? [MissionPlan.PlanSHA256, selectedTask.TaskID] : [];
    const signature = [goal.Stage, ...(repair ? ['REPAIR_REQUIRED'] : taskIdentity), workIdentity].join(':');
    const newEvidence = Evidence.length > goal.Evidence.length;
    const progress = repair ? verifiedCheckpoint != null && !seen.includes(signature) : observed.Outcome === 'SUCCESS' &&
      (newEvidence || (evidenceStage ? selectedTask != null && proof.length > 0 : !seen.includes(signature)));
    const count = progress ? 0 : goal.Progress.NoProgress + 1;
    const expired = checkDeadline(goal);
    const desired = goal.StopRequested ?? (expired ? 'PAUSED' : null);
    const MissionTaskReceipts = [...(goal.MissionTaskReceipts ?? [])];
    if (selectedTask && observed.Outcome === 'SUCCESS' && progress) {
      MissionTaskReceipts.push({ PlanSHA256: MissionPlan.PlanSHA256, TaskID: selectedTask.TaskID,
        ExecutionID: executionID, CheckpointSHA256: observed.CheckpointSHA256,
        ...(observed.WorkerResult && { WorkerResult: observed.WorkerResult }) });
    }
    const nextTask = nextGoalMissionTask(MissionPlan, MissionTaskReceipts);
    const complete = !desired && goal.Stage === 'REVIEWING' && observed.Outcome === 'SUCCESS' &&
      (verifiedCheckpoint || proof.length > 0) &&
      !nextTask && Evidence.length === goal.AcceptanceCriteria.length;
    const stage = observed.Outcome === 'REPAIR_REQUIRED' && progress ? (MissionPlan?.Binding ? 'PLANNING' : 'RUNNING') :
      observed.Outcome === 'SUCCESS' && progress ? nextTask?.Stage ?? stageNext[goal.Stage] : goal.Stage;
    const status = desired ?? (complete ? 'COMPLETED' : count >= noProgressLimit ? 'BLOCKED' :
      observed.Outcome === 'FAILED' ? 'FAILED' : observed.Outcome === 'INTERRUPTED' ? 'PAUSED' : 'READY');
    const awaiting = status === 'READY' && progress && nextTask && stageActivation?.applies({ ...goal, Stage: stage });
    return save(goal, restored ? 'RESTORED_RECONCILED' : 'RECONCILED', {
      CurrentStatus: awaiting ? 'WAITING_PROVIDER' : status, Stage: stage,
      Lease: null, PendingObservation: null, RecoveryReviewRequired: false,
      Evidence, AgentSessions, ContextCheckpoint, MissionPlan, MissionTaskReceipts,
      ...(observed.Assessment && { LastAssessment: observed.Assessment,
        AssessmentHistory: [...(goal.AssessmentHistory ?? []), observed.Assessment] }),
      CompletedAt: complete ? new Date(now()).toISOString() : null, StopRequested: null, StopReason: null,
      NextAction: status === 'READY' ? stage : null,
      NextTaskID: status === 'READY' && stage === nextTask?.Stage ? nextTask.TaskID : null,
      BlockedReason: desired ? goal.StopReason ?? (expired ? 'GOAL_DEADLINE_ELAPSED' : goal.BlockedReason) :
        awaiting ? 'GOAL_ACTIVATION_PENDING' :
        status === 'BLOCKED' ? 'GOAL_NO_PROGRESS' : status === 'PAUSED' ? 'GOAL_INTERRUPTED' : null,
      LastCheckpoint: { SHA256: observed.CheckpointSHA256, ObservationSHA256: observed.ObservationSHA256,
        ExecutionID: executionID, ...(session ? { AgentSession: session } : {}) },
      Progress: { ...goal.Progress, Verified: Evidence.length, NoProgress: count },
      GitHubReferences: Evidence.filter(row => row.GitHubURL).map(row => row.GitHubURL),
      MissionIDs: [...new Set([...goal.MissionIDs, ...[observed.MissionID].filter(Boolean)])],
      CodexThreadIDs: [...new Set([...goal.CodexThreadIDs, ...[observed.CodexThreadID].filter(Boolean)])],
      SeenObservations: [...new Set([...seen, signature])],
      CompletedExecutions: [...goal.CompletedExecutions, executionID] });
  };

  const create = async (input, origin, enqueue = false) => {
    const specification = normalize(input, now());
    if (!origin && specification.GoalID.startsWith('goal-b-')) fail('GOAL_BACKLOG_PROMOTION_REQUIRED');
    if (origin) specification.BacklogOrigin = origin;
    project(specification.ProjectID);
    const stable = { ...specification };
    delete stable.CreatedAt;
    const RegistrationSHA256 = digest(stable);
    const existing = await read(stable.GoalID);
    if (existing) {
      if (existing.RegistrationSHA256 !== RegistrationSHA256) fail('GOAL_REGISTRATION_COLLISION');
      return existing;
    }
    if (now() >= Date.parse(stable.Deadline)) fail('GOAL_DEADLINE_ELAPSED');
    const goals = await all();
    if (goals.size >= registryMaxGoals) fail('GOAL_REGISTRY_LIMIT');
    checkLinks(goals, specification);
    return save({ ...specification, RegistrationSHA256, Revision: 0, History: [], CurrentStatus: enqueue ? 'READY' : 'DRAFT',
      MissionIDs: [], CodexThreadIDs: [], AgentSessions: [], ContextCheckpoint: null, MissionPlan: null, AssignedSupervisor: null, AssignedWorkers: [],
      BudgetPolicy: allowedPolicy, QuotaPolicy: quotaPolicy, Progress: { Verified: 0, NoProgress: 0, Iterations: 0 },
      Stage: 'PLANNING', Evidence: [], Lease: null, LastCheckpoint: null, NextAction: enqueue ? 'PLANNING' : 'OWNER_READY', SeenObservations: [],
      BlockedReason: null, GitHubReferences: [], CompletedAt: null, StopRequested: null, CompletedExecutions: [] },
    enqueue ? 'BACKLOG_GOAL_QUEUED' : 'CREATED', {});
  };
  const publicationStillVerified = async (goal, proof) => {
    for (const missionID of goal.MissionIDs) {
      if (await Promise.resolve().then(() => verifyPublication?.({ goal, missionID, proof })).catch(() => false) === true) {
        return true;
      }
    }
    return false;
  };
  const recordedReviewBlocker = async goal => {
    const stored = goal.ContextCheckpoint;
    const checkpoint = stored && providerNeutralCheckpoint(stored.State);
    if (!checkpoint || checkpoint.SHA256 !== stored.SHA256 || checkpoint.SHA256 !== goal.LastCheckpoint?.SHA256 ||
        checkpoint.State.GoalID !== goal.GoalID || checkpoint.State.ExecutionID !== goal.LastCheckpoint.ExecutionID ||
        !goal.CompletedExecutions.includes(checkpoint.State.ExecutionID) ||
        goal.Evidence.some(row => row.CommitSHA !== checkpoint.State.GitHead)) {
      return 'GOAL_FINAL_ACCEPTANCE_CHECKPOINT_UNVERIFIED';
    }
    const publications = goal.Evidence.filter(row => row.Kind === 'GITHUB_CHECKPOINT');
    if (!publications.length) return 'GOAL_FINAL_ACCEPTANCE_CHECKPOINT_UNVERIFIED';
    for (const proof of publications) {
      if (!await publicationStillVerified(goal, proof)) return 'GOAL_PUBLICATION_UNVERIFIED';
    }
    return null;
  };
  const resumeAcceptedReview = async goal => {
    const blocker = await recordedReviewBlocker(goal);
    return serialize(async () => {
      const current = await requireGoal(goal.GoalID);
      if (current.Revision !== goal.Revision || current.CurrentStatus !== 'PAUSED') fail('GOAL_REVISION_OR_TERMINAL');
      if (checkDeadline(current)) return eventHold(current, 'PAUSED', 'GOAL_DEADLINE_ELAPSED');
      if (blocker) return eventHold(current, 'PAUSED', blocker);
      return save(current, 'ACCEPTANCE_RECONCILED_ON_RESUME', { CurrentStatus: 'COMPLETED', BlockedReason: null,
        StopRequested: null, StopReason: null, NextAction: null, NextTaskID: null, CompletedAt: new Date(now()).toISOString() });
    });
  };
  const applyOwnerAction = async (id, action, revision) => {
    const goal = await requireGoal(id);
    if (goal.Revision !== revision || terminal.has(goal.CurrentStatus)) fail('GOAL_REVISION_OR_TERMINAL');
    if (!['READY', 'RESUME', 'PAUSE', 'STOP', 'CANCEL'].includes(action)) fail('GOAL_OWNER_ACTION_INVALID');
    if (action === 'READY' || action === 'RESUME') {
      if (pendingNativeMirror(goal)) fail('GOAL_NATIVE_MIRROR_PENDING');
      if ((action === 'READY' ? goal.CurrentStatus !== 'DRAFT' : goal.CurrentStatus !== 'PAUSED') ||
          goal.Lease || goal.BlockedReason === 'GOAL_EXECUTION_UNCERTAIN' || checkDeadline(goal)) fail('GOAL_RESUME_DENIED');
      if (action === 'RESUME' && goal.Stage === 'REVIEWING' && goal.MissionPlan?.Binding &&
          goal.Evidence.length === goal.AcceptanceCriteria.length &&
          !nextGoalMissionTask(goal.MissionPlan, goal.MissionTaskReceipts)) {
        return { [pausedReview]: goal };
      }
      return save(goal, action, { CurrentStatus: 'READY', BlockedReason: null, StopRequested: null, NextAction: goal.Stage });
    }
    const desired = action === 'CANCEL' ? 'CANCELLED' : 'PAUSED';
    if (goal.Lease) return save(goal, action, { StopRequested: desired, StopReason: 'OWNER_' + action,
      BlockedReason: stagedHoldReasons.has(goal.BlockedReason) ? goal.BlockedReason : 'OWNER_' + action });
    return save(goal, action, { CurrentStatus: desired, BlockedReason: 'OWNER_' + action, NextAction: null });
  };
  const deliverBacklogCompletion = async goal => {
    const requiredKinds = ['TEST', 'REVIEW', 'GITHUB_CHECKPOINT'];
    if (!requiredKinds.every(kind => goal.Evidence.some(row => row.Kind === kind)) || typeof verifyPublication !== 'function' ||
        !matches(goal.LastCheckpoint?.SHA256, sha) || !Number.isFinite(Date.parse(goal.CompletedAt))) {
      return 'AWAITING_RELEASE_EVIDENCE';
    }
    for (const proof of goal.Evidence.filter(row => row.Kind === 'GITHUB_CHECKPOINT')) {
      if (!await publicationStillVerified(goal, proof)) return 'WAITING_PUBLICATION_VERIFICATION';
    }
    const payload = { ...goal.BacklogOrigin, GoalID: goal.GoalID, ProjectID: goal.ProjectID,
      CompletedAt: goal.CompletedAt, CheckpointSHA256: goal.LastCheckpoint?.SHA256, Evidence: goal.Evidence };
    return resolveBacklogGoal(goal.ProjectID, { ItemID: payload.ItemID, FindingSHA256: payload.FindingSHA256,
      GoalID: payload.GoalID, CompletionSHA256: digest(payload) });
  };
  const deliverBacklogCompletions = async () => {
    for (const goal of (await all()).values()) {
      if (goal.CurrentStatus !== 'COMPLETED' || !backlogOrigin(goal.BacklogOrigin) ||
          goal.BacklogDeliveryImported || ['RESOLVED', 'SOURCE_CHANGED', 'AWAITING_RELEASE_EVIDENCE'].includes(goal.BacklogDelivery)) continue;
      const status = await deliverBacklogCompletion(goal).catch(() => 'BACKLOG_UNAVAILABLE');
      if (status === goal.BacklogDelivery) continue;
      await serialize(async () => {
        const current = await requireGoal(goal.GoalID);
        if (current.Revision === goal.Revision) {
          await save(current, 'BACKLOG_DELIVERY', { BacklogDelivery: status }, status);
        }
      });
    }
  };
  return Object.freeze({
    create: input => serialize(() => create(input)),
    createFromBacklog: ({ projectID, origin, specification, enqueue = false } = {}) => serialize(async () => {
      if (!matches(projectID, key) || !backlogOrigin(origin) || typeof getBacklogSource !== 'function' ||
          typeof enqueue !== 'boolean' ||
          !fits(specification, ['Title', 'Objective', 'Deadline', 'TimeZone', 'Constraints', 'AcceptanceCriteria'])) {
        fail('GOAL_BACKLOG_PROMOTION_INVALID');
      }
      const historical = await read('goal-b-' + digest([projectID, origin.ItemID]).slice(0, 56));
      const GoalID = historical?.BacklogOrigin?.FindingSHA256 === origin.FindingSHA256 ? historical.GoalID :
        'goal-b-' + digest([projectID, origin.ItemID, origin.FindingSHA256]).slice(0, 56);
      const previous = historical?.GoalID === GoalID ? historical : await read(GoalID);
      const source = previous ?? await getBacklogSource(projectID, origin);
      if (!source) fail('GOAL_BACKLOG_SOURCE_NOT_READY');
      return create({ ...specification, GoalID, ProjectID: projectID, Owner: 'LOCAL_OWNER', Priority: source.Priority,
        Dependencies: [] }, { ItemID: origin.ItemID, FindingSHA256: origin.FindingSHA256, ReproductionSHA256: origin.ReproductionSHA256 }, enqueue);
    }),
    reconcileBacklog: () => {
      if (typeof resolveBacklogGoal !== 'function') return Promise.resolve();
      if (!backlogDelivery) backlogDelivery = deliverBacklogCompletions().finally(() => { backlogDelivery = null; });
      return backlogDelivery;
    },
    show: requireGoal,
    withNativeGoalMirror: async (id, operation) => {
      if (!matches(nativeMetadataStore, key) || !matches(id, key)) fail('GOAL_NATIVE_MIRROR_SCOPE');
      const release = await missionLock(directory, '.native-' + id).acquire().catch(error => {
        if (error.code === 'MISSION_OWNED') fail('GOAL_NATIVE_MIRROR_BUSY');
        throw error;
      });
      try { return await operation(); } finally { await release(); }
    },
    nativeMirror: (id, revision, transition, details) => serialize(async () => {
      const goal = await requireGoal(id);
      const terminalCleanup = goal.CurrentStatus === 'CANCELLED' && ['PREPARE_CLEAR', 'CONFIRM_CLEAR'].includes(transition);
      const reconciliation = goal.CurrentStatus === 'WAITING_PROVIDER' && goal.BlockedReason === 'GOAL_NATIVE_MIRROR_PENDING' &&
        transition !== 'PREPARE';
      if (!matches(nativeMetadataStore, key) || goal.NativeGoalMirrorImported || goal.Lease ||
          (!terminalCleanup && !reconciliation && !['DRAFT', 'PAUSED'].includes(goal.CurrentStatus)) ||
          goal.Revision !== revision) fail('GOAL_NATIVE_MIRROR_SCOPE');
      const existing = goal.NativeGoalMirror;
      if (transition === 'PREPARE') {
        if (existing || details?.StoreID !== nativeMetadataStore || !matches(details.ThreadID, /^[a-zA-Z0-9-]{1,100}$/) ||
            !Number.isSafeInteger(details.TokenBudget) || details.TokenBudget < 1) fail('GOAL_NATIVE_MIRROR_SCOPE');
        const duplicate = [...(await all()).values()].some(row => row.NativeGoalMirror?.StoreID === nativeMetadataStore &&
          row.NativeGoalMirror.ThreadID === details.ThreadID);
        if (duplicate) fail('GOAL_NATIVE_THREAD_ALREADY_BOUND');
        const NativeGoalMirror = { StoreID: nativeMetadataStore, ThreadID: details.ThreadID,
          TokenBudget: details.TokenBudget, ObjectiveSHA256: digest(goal.Objective), State: 'PREPARED' };
        return save(goal, 'NATIVE_MIRROR_PREPARED', { NativeGoalMirror });
      }
      const prior = { CONFIRM: ['PREPARED'], PREPARE_CLEAR: terminalCleanup ? ['MIRRORED', 'PREPARED'] : ['MIRRORED'],
        CONFIRM_CLEAR: ['CLEAR_PENDING'] };
      const next = { CONFIRM: 'MIRRORED', PREPARE_CLEAR: 'CLEAR_PENDING', CONFIRM_CLEAR: 'CLEARED' };
      if (!existing || existing.StoreID !== nativeMetadataStore ||
          !Object.hasOwn(prior, transition) || !prior[transition].includes(existing.State)) fail('GOAL_NATIVE_MIRROR_SCOPE');
      return save(goal, 'NATIVE_MIRROR_' + next[transition], {
        NativeGoalMirror: { ...existing, State: next[transition] }
      });
    }),
    list: async ({ projectID, offset = 0, limit = 50 } = {}) => {
      if (projectID !== undefined) project(projectID);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        fail('GOAL_PAGE_INVALID');
      }
      const rows = [...(await all()).values()].filter(goal => !projectID || goal.ProjectID === projectID).sort(sort);
      const Items = rows.slice(offset, offset + limit).map(({ History, ...summary }) => {
        for (const field of ['CompletedExecutions', 'Objective', 'ContextCheckpoint', 'MissionPlan', 'MissionTaskReceipts', 'PendingObservation', 'AssessmentHistory', 'LastAssessment']) delete summary[field];
        return { ...summary, HistoryEvents: History.length };
      });
      return { Total: rows.length, Items };
    },
    snapshot: ids => serialize(async () => {
      const full = ids === 'ALL';
      if (!full && (!Array.isArray(ids) || !ids.length || ids.length > scopedSnapshotMaxGoals ||
          !ids.every(id => matches(id, key)))) {
        fail('GOAL_SNAPSHOT_SCOPE_INVALID');
      }
      const graph = await all();
      const selected = full ? graph : new Map();
      const pending = full ? [] : [...ids];
      while (pending.length) {
        const id = pending.pop();
        if (selected.has(id)) continue;
        const goal = graph.get(id);
        if (!goal || selected.size >= scopedSnapshotMaxGoals) fail('GOAL_SNAPSHOT_SCOPE_INVALID');
        selected.set(id, goal);
        pending.push(...[goal.ParentGoalID, ...goal.Dependencies].filter(Boolean));
      }
      const data = { Version: 1, CreatedAt: new Date(now()).toISOString(), Goals: [...selected.values()].sort(sort) };
      if (Buffer.byteLength(JSON.stringify(data)) > controllerSnapshotMaxBytes) fail('GOAL_SNAPSHOT_SIZE_LIMIT');
      return { ...data, SHA256: digest(data) };
    }),
    ownerAction: async (id, action, revision) => {
      const result = await serialize(() => applyOwnerAction(id, action, revision));
      return result[pausedReview] ? resumeAcceptedReview(result[pausedReview]) : result;
    },
    authorizeOwnerRetry: receipt => serialize(async () => {
      const goal = await requireGoal(receipt.GoalID);
      const retries = [...(goal.OwnerRetryHistory ?? []), goal.OwnerRetry].filter(Boolean);
      if (retries.some(record => record.ReceiptSHA256 === digest(receipt))) return goal;
      const previous = goal.OwnerRetry;
      const followsNoSend = previous?.ExecutionID && receipt.PreviousExecutionID === previous.ExecutionID &&
        goal.BlockedReason === 'GOAL_OWNER_RETRY_CONSUMED_NO_SEND' &&
        (goal.AdditionalNoSendRecoveries ?? []).some(record =>
          record.Lease.ExecutionID === previous.ExecutionID && record.EvidenceSHA256 === receipt.PreviousNoSendSHA256);
      const terminated = goal.TerminatedExecutions?.at(-1);
      const followsTermination = previous?.ExecutionID && receipt.PreviousExecutionID === previous.ExecutionID &&
        goal.BlockedReason === 'GOAL_LOCAL_EXECUTION_TERMINATED' &&
        terminated?.Lease.ExecutionID === previous.ExecutionID && terminated.Revision === goal.Revision - 1 &&
        terminated.ProviderOutcome === 'UNKNOWN' && matches(receipt.PreviousTerminationSHA256, sha) &&
        terminated.RecoverySHA256 === receipt.PreviousTerminationSHA256 &&
        terminated.LedgerReleaseSHA256 === receipt.PreviousLedgerReleaseSHA256;
      if (!(previous ? followsNoSend || followsTermination : goal.BlockedReason === 'GOAL_NO_PROGRESS') ||
          goal.CurrentStatus !== 'BLOCKED' ||
          goal.Revision !== receipt.Revision || goal.Stage !== 'RUNNING' || goal.Lease || goal.StopRequested ||
          goal.PendingObservation || goal.RecoveryReviewRequired || checkDeadline(goal) ||
          !matches(receipt.GrantSHA256,sha) || !Number.isSafeInteger(receipt.ExpiresAt) ||
          receipt.ExpiresAt <= now() || receipt.ExpiresAt > now() + 120000 ||
          await verifyOwnerRetry?.(receipt,goal) !== true) fail('GOAL_OWNER_RETRY_DENIED');
      return save(goal,'OWNER_RETRY_AUTHORIZED',{ CurrentStatus:'READY', BlockedReason:null, NextAction:goal.Stage,
        ...(previous && { OwnerRetryHistory:retries }),
        OwnerRetry:{ Receipt:receipt, ReceiptSHA256:digest(receipt), ExecutionID:null } });
    }),
    claim: (id, admission) => serialize(async () => {
      const goal = await requireGoal(id);
      if (admission?.BasedOnRevision != null && admission.BasedOnRevision !== goal.Revision) return goal;
      if (!startable(goal)) return goal;
      const retry = goal.Stage === 'RUNNING' ? goal.OwnerRetry : null;
      if (retry && (retry.ExecutionID || retry.Receipt.ExpiresAt <= now() ||
          digest(retry.Receipt) !== retry.ReceiptSHA256 || await verifyOwnerRetry?.(retry.Receipt,goal) !== true)) {
        return eventHold(goal,'BLOCKED','GOAL_OWNER_RETRY_UNAVAILABLE');
      }
      if (retry && (!admission?.Allowed || admission.AdmissionSHA256 !== retry.Receipt.GrantSHA256) &&
          admission?.Preliminary !== true) return goal;
      if (checkDeadline(goal)) return eventHold(goal, 'PAUSED', 'GOAL_DEADLINE_ELAPSED');
      if (pendingNativeMirror(goal)) return eventHold(goal, 'WAITING_PROVIDER', 'GOAL_NATIVE_MIRROR_PENDING');
      if (!await checkBacklogSource(goal)) {
        return eventHold(goal, 'WAITING_DEPENDENCY', 'GOAL_BACKLOG_SOURCE_NOT_READY');
      }
      for (const dependency of goal.Dependencies) {
        if ((await read(dependency))?.CurrentStatus !== 'COMPLETED') return eventHold(goal, 'WAITING_DEPENDENCY', 'GOAL_DEPENDENCY_PENDING');
      }
      if (goal.Progress.Iterations >= 16) return eventHold(goal, 'BLOCKED', 'GOAL_ITERATION_LIMIT');
      if (admission?.Preliminary === true) {
        if (goal.CurrentStatus === 'WAITING_DEPENDENCY') {
          return save(goal, 'DEPENDENCIES_SATISFIED', { CurrentStatus: 'READY', BlockedReason: null, NextAction: goal.Stage });
        }
        return goal;
      }
      if (!admission?.Allowed) {
        if (stageActivation?.applies(goal) && goal.BlockedReason === 'GOAL_ACTIVATION_PENDING' &&
            ['GOAL_ADMISSION_UNAVAILABLE','INDEPENDENT_TEST_SCOPE_UNVERIFIED','GOAL_ADMISSION_INVALID'].includes(admission?.Reason)) return goal;
        const state = holdReasons.has(admission?.State) ? admission.State : 'WAITING_PROVIDER';
        return eventHold(goal, state, bounded(admission?.Reason, 120) ? admission.Reason : 'GOAL_ADMISSION_UNCONFIRMED');
      }
      if (admission.AdapterID != null && (!matches(admission.AdapterID, key) || !modes.has(admission.Mode)) ||
          admission.AdapterID == null && admission.Mode != null) fail('GOAL_ADAPTER_ASSIGNMENT_INVALID');
      if (!matches(admission.AdmissionSHA256, sha) || !matches(admission.ClaimNonce, key) || admission.Stage !== goal.Stage ||
          admission.Revision !== goal.Revision || !Number.isSafeInteger(admission.ExpiresAt) ||
          admission.ExpiresAt <= now() || admission.ExpiresAt > now() + 120000) fail('GOAL_ADMISSION_INVALID');
      for (const other of (await all()).values()) {
        if (await holdsExecutionSlot(other)) return retry ? goal :
          eventHold(goal, 'WAITING_PROVIDER', 'GOAL_EXECUTION_SLOT_OCCUPIED');
      }
      if (!workStates.has(goal.Stage)) fail('GOAL_STAGE_INVALID');
      const task = goal.Stage === 'PLANNING' ? null : nextGoalMissionTask(goal.MissionPlan, goal.MissionTaskReceipts);
      if (goal.Stage !== 'PLANNING' && goal.MissionPlan?.Binding && (!task || task.Stage !== goal.Stage)) {
        return eventHold(goal, 'BLOCKED', 'GOAL_MISSION_PLAN_ACCEPTANCE_INCOMPLETE');
      }
      if (goal.Stage !== 'PLANNING' && goal.MissionPlan && !goal.MissionPlan.Binding && admission.ManagedDispatch === true) {
        return eventHold(goal, 'BLOCKED', 'GOAL_MISSION_PLAN_REQUALIFICATION_REQUIRED');
      }
      const Activation = stageActivation?.applies(goal) ? { SHA256: admission.ActivationSHA256,
        Revision: goal.Revision, ExpiresAt: admission.ExpiresAt, AdmissionSHA256: admission.AdmissionSHA256 } : null;
      if (Activation && (admission.ManagedDispatch !== true || !await activationValid(goal, Activation) ||
          admission.ExpiresAt <= now())) return eventHold(goal, 'WAITING_PROVIDER', 'GOAL_ACTIVATION_PENDING');
      if (checkDeadline(goal)) return eventHold(goal, 'PAUSED', 'GOAL_DEADLINE_ELAPSED');
      const ExecutionID = randomUUID();
      return save(goal, 'CLAIMED', { CurrentStatus: goal.Stage, BlockedReason: null, NextAction: goal.Stage,
        ...(retry && { OwnerRetry:{ ...retry, ExecutionID } }),
        Lease: { ExecutionID, ClaimNonce: admission.ClaimNonce, AdmissionSHA256: admission.AdmissionSHA256,
          StartedAt: new Date(now()).toISOString(), Stage: goal.Stage, AdapterID: admission.AdapterID ?? null, Mode: admission.Mode ?? null,
          ...(Activation && { Activation }),
          ...(task ? { TaskID: task.TaskID, PlanSHA256: goal.MissionPlan.PlanSHA256 } : {}),
          ...(admission.ManagedDispatch === true ? { AdmissionExpiresAt: admission.ExpiresAt } : {}) },
        Progress: { ...goal.Progress, Iterations: goal.Progress.Iterations + 1 } });
    }),
    prepareObservation: (id, executionID, observed) => serialize(() => reconcile(id, executionID, observed, { prepare: true })),
    stageObservation: (id, executionID, observed) => serialize(() => reconcile(id, executionID, observed, { stageOnly: true })),
    reconcile: (id, executionID, observed) => serialize(() => reconcile(id, executionID, observed)),
    recoverTerminated: request => serialize(async () => {
      const { GoalID, Revision, ExecutionID, LeaseSHA256, EvidenceSHA256, LedgerReleaseSHA256 } = request;
      if (typeof verifyTerminatedRecovery !== 'function' ||
          ![LeaseSHA256, EvidenceSHA256, LedgerReleaseSHA256].every(value => matches(value, sha))) {
        fail('GOAL_TERMINATED_RECOVERY_AUTHORITY_REQUIRED');
      }
      const goal = await requireGoal(GoalID);
      const prior = (goal.TerminatedExecutions ?? []).find(row => row.Lease.ExecutionID === ExecutionID);
      if (prior?.RecoverySHA256 === digest(request)) return goal;
      if (prior || goal.Revision !== Revision || goal.CurrentStatus !== 'BLOCKED' ||
          goal.BlockedReason !== 'GOAL_EXECUTION_UNCERTAIN' || goal.PendingObservation ||
          goal.RecoveryReviewRequired || goal.StopRequested || goal.Lease?.ExecutionID !== ExecutionID ||
          digest(goal.Lease) !== LeaseSHA256 || !goal.Lease.DispatchAuthorizedAt ||
          goal.CompletedExecutions.includes(ExecutionID) || !goal.History.some(event =>
            event.Type === 'DISPATCH_AUTHORIZED' && event.ExecutionID === ExecutionID)) {
        fail('GOAL_TERMINATED_RECOVERY_SCOPE_DENIED');
      }
      if (await verifyTerminatedRecovery({ request, goal }) !== true) fail('GOAL_TERMINATED_RECOVERY_UNVERIFIED');
      const localTest = request.LocalTestNoSend === true;
      if (localTest && (goal.Stage !== 'VERIFYING' || goal.Lease.AdapterID !== 'local-deterministic' ||
          goal.Lease.Mode !== 'DETERMINISTIC')) fail('GOAL_TERMINATED_RECOVERY_SCOPE_DENIED');
      const reason = localTest ? 'GOAL_LOCAL_TEST_NO_SEND_RECOVERED' : 'GOAL_LOCAL_EXECUTION_TERMINATED';
      return save(goal, localTest ? 'LOCAL_TEST_NO_SEND_RECOVERED' : 'LOCAL_EXECUTION_TERMINATED', {
        CurrentStatus: localTest ? 'READY' : 'BLOCKED', BlockedReason: localTest ? null : reason,
        Lease: null, NextAction: localTest ? goal.Stage : null,
        TerminatedExecutions: [...(goal.TerminatedExecutions ?? []),
          { ...request, Lease: goal.Lease, RecoverySHA256: digest(request), ProviderOutcome: 'UNKNOWN' }]
      }, reason);
    }),
    recoverNoSend: ({ GoalID, Revision, ExecutionID, EvidenceSHA256 }) => serialize(async () => {
      if (typeof verifyNoSendRecovery !== 'function' || !matches(EvidenceSHA256, sha)) fail('GOAL_NO_SEND_AUTHORITY_REQUIRED');
      const goal = await requireGoal(GoalID);
      const recovered = [goal.NoSendRecovery, ...(goal.AdditionalNoSendRecoveries ?? [])]
        .find(record => record?.Lease?.ExecutionID === ExecutionID);
      if (recovered?.Revision === Revision && recovered.EvidenceSHA256 === EvidenceSHA256) return goal;
      if (recovered || goal.Revision !== Revision || goal.CurrentStatus !== 'BLOCKED' ||
          goal.BlockedReason !== 'GOAL_EXECUTION_UNCERTAIN' || goal.PendingObservation ||
          goal.RecoveryReviewRequired || goal.StopRequested || goal.Lease?.ExecutionID !== ExecutionID ||
          !goal.Lease.DispatchAuthorizedAt || goal.CompletedExecutions.includes(ExecutionID) ||
          !goal.History.some(event=>event.Type === 'DISPATCH_AUTHORIZED' && event.ExecutionID === ExecutionID)) {
        fail('GOAL_NO_SEND_SCOPE_DENIED');
      }
      const recovery = { GoalID, Revision, ExecutionID, EvidenceSHA256 };
      if (await verifyNoSendRecovery(recovery,goal) !== true) fail('GOAL_NO_SEND_EVIDENCE_UNVERIFIED');
      const retryConsumed = goal.OwnerRetry?.ExecutionID === ExecutionID;
      const reason = retryConsumed ? 'GOAL_OWNER_RETRY_CONSUMED_NO_SEND' : 'GOAL_NO_SEND_RECOVERED';
      const record = { Revision, EvidenceSHA256, Lease:goal.Lease };
      const history = goal.NoSendRecovery
        ? { AdditionalNoSendRecoveries:[...(goal.AdditionalNoSendRecoveries ?? []), record] }
        : { NoSendRecovery:record };
      return save(goal,'NO_SEND_RECOVERED',{ CurrentStatus:retryConsumed ? 'BLOCKED' : 'PAUSED', BlockedReason:reason,
        Lease:null, NextAction:null, ...history },reason);
    }),
    recoverNoProgress: ({ GoalID, Revision, ExecutionID, EvidenceSHA256 }) => serialize(async () => {
      if (typeof verifyNoProgressRecovery !== 'function' || !matches(EvidenceSHA256, sha)) {
        fail('GOAL_NO_PROGRESS_RECOVERY_AUTHORITY_REQUIRED');
      }
      const goal = await requireGoal(GoalID);
      const prior = [goal.NoProgressRecovery, ...(goal.AdditionalNoProgressRecoveries ?? [])]
        .find(record => record?.Lease?.ExecutionID === ExecutionID);
      if (prior?.Revision === Revision && prior.EvidenceSHA256 === EvidenceSHA256) return goal;
      if (prior || goal.Revision !== Revision || goal.CurrentStatus !== 'BLOCKED' ||
          goal.BlockedReason !== 'GOAL_EXECUTION_UNCERTAIN' || goal.PendingObservation ||
          goal.RecoveryReviewRequired || goal.StopRequested || goal.Lease?.ExecutionID !== ExecutionID ||
          !goal.Lease.DispatchAuthorizedAt || goal.CompletedExecutions.includes(ExecutionID) ||
          !goal.History.some(event=>event.Type === 'DISPATCH_AUTHORIZED' && event.ExecutionID === ExecutionID)) {
        fail('GOAL_NO_PROGRESS_RECOVERY_SCOPE_DENIED');
      }
      if (await verifyNoProgressRecovery({ GoalID, Revision, ExecutionID, EvidenceSHA256 },goal) !== true) {
        fail('GOAL_NO_PROGRESS_RECOVERY_UNVERIFIED');
      }
      const noProgress = goal.Progress.NoProgress + 1;
      const blocked = noProgress >= noProgressLimit;
      const reason = blocked ? 'GOAL_NO_PROGRESS' : 'GOAL_WORKER_NO_PROGRESS_RECOVERED';
      const record = { Revision, EvidenceSHA256, Lease:goal.Lease, ProviderTurn:'COMPLETED',
        ApplicationOutcome:'NO_PROGRESS', WorkerDiff:'EMPTY' };
      const history = goal.NoProgressRecovery
        ? { AdditionalNoProgressRecoveries:[...(goal.AdditionalNoProgressRecoveries ?? []), record] }
        : { NoProgressRecovery:record };
      return save(goal,'WORKER_NO_PROGRESS_RECOVERED',{
        CurrentStatus:blocked ? 'BLOCKED' : 'PAUSED', BlockedReason:reason, Lease:null, NextAction:null,
        Progress:{ ...goal.Progress, NoProgress:noProgress },
        ...history
      },reason);
    }),
    reconcileRestored: (id, executionID, snapshotSHA256) => serialize(async () => {
      const goal = await requireGoal(id);
      if (!goal.RecoveryReviewRequired || goal.Lease?.ExecutionID !== executionID || !matches(snapshotSHA256, sha) ||
          goal.RecoverySnapshotSHA256 !== snapshotSHA256 || typeof verifyRestoredCheckpoint !== 'function' ||
          typeof verifySettlement !== 'function') fail('GOAL_RESTORE_AUTHORITY_REQUIRED');
      const observation = pendingObservation(goal, true);
      const state = observation?.ContextCheckpoint?.State;
      if (!state || typeof state.BudgetReservationID !== 'string') fail('GOAL_RESTORE_CHECKPOINT_INVALID');
      const permitted = await verifyRestoredCheckpoint({ goal, checkpoint: state, snapshotSHA256 });
      if (permitted !== true) fail('GOAL_RESTORE_CHECKPOINT_UNVERIFIED');
      return reconcile(id, executionID, observation, { restored: true });
    }),
    fence: (id, executionID, reason) => serialize(async () => {
      const goal = await requireGoal(id);
      if (goal.Lease?.ExecutionID !== executionID) fail('GOAL_EXECUTION_SCOPE');
      if (isUndispatched(goal)) return endUndispatched(goal, 'GOAL_ADMISSION_INTERRUPTED_BEFORE_DISPATCH');
      if (goal.PendingObservation && (stagedHoldReasons.has(reason) || reason === 'GOAL_PENDING_OBSERVATION_MISMATCH')) {
        return eventHold(goal, 'BLOCKED', reason);
      }
      const observation = pendingObservation(goal);
      if (observation && !await settlementConfirmed(goal, observation.ContextCheckpoint)) {
        return eventHold(goal, 'BLOCKED', 'GOAL_BUDGET_SETTLEMENT_UNVERIFIED');
      }
      return eventHold(goal, 'BLOCKED', 'GOAL_EXECUTION_UNCERTAIN');
    }),
    beginDispatch: (id, executionID, claimNonce) => serialize(async () => {
      const goal = await requireGoal(id);
      if (goal.Lease?.ExecutionID !== executionID || goal.Lease.ClaimNonce !== claimNonce ||
          goal.CurrentStatus !== goal.Stage || !Number.isSafeInteger(goal.Lease.AdmissionExpiresAt) ||
          goal.Lease.DispatchAuthorizedAt || goal.RecoveryReviewRequired || goal.PendingObservation) fail('GOAL_UNDISPATCHED_SCOPE');
      if (goal.StopRequested || dispatchExpired(goal)) {
        return endUndispatched(goal, 'GOAL_ADMISSION_EXPIRED');
      }
      if (goal.OwnerRetry?.ExecutionID === executionID &&
          await verifyOwnerRetry?.(goal.OwnerRetry.Receipt,goal) !== true) {
        return endUndispatched(goal,'GOAL_OWNER_RETRY_REVOKED');
      }
      if (!await checkBacklogSource(goal)) return endUndispatched(goal, 'GOAL_BACKLOG_SOURCE_NOT_READY');
      if ((goal.Lease.Activation || stageActivation?.applies(goal)) &&
          (!stageActivation?.applies(goal) || !await activationValid(goal, goal.Lease.Activation))) {
        return endUndispatched(goal, 'GOAL_ACTIVATION_REVOKED');
      }
      if (dispatchExpired(goal)) return endUndispatched(goal, 'GOAL_ADMISSION_EXPIRED');
      return save(goal, 'DISPATCH_AUTHORIZED', { Lease: {
        ...goal.Lease, DispatchAuthorizedAt: new Date(now()).toISOString()
      } });
    }),
    recover: ({ stagedOnly = false } = {}) => serialize(async () => {
      let count = 0;
      let reconciled = 0;
      for (const goal of (await all()).values()) {
        if (!goal.Lease) continue;
        const pending = goal.PendingObservation;
        if (stagedOnly && (!pending || goal.RecoveryReviewRequired || goal.CurrentStatus !== 'BLOCKED' ||
          !stagedHoldReasons.has(goal.BlockedReason))) continue;
        if (goal.BlockedReason === 'GOAL_PENDING_OBSERVATION_MISMATCH') {
          count += 1;
          continue;
        }
        if (isUndispatched(goal)) {
          await endUndispatched(goal, 'GOAL_ADMISSION_INTERRUPTED_BEFORE_DISPATCH');
          continue;
        }
        const observation = pendingObservation(goal);
        if (observation) {
          try {
            await reconcile(goal.GoalID, goal.Lease.ExecutionID, observation);
            reconciled += 1;
            continue;
          } catch (error) {
            if (!stagedHoldReasons.has(error.message)) throw error;
            await eventHold(goal, 'BLOCKED', error.message);
            count += 1;
            continue;
          }
        }
        await eventHold(goal, 'BLOCKED', pending && !goal.RecoveryReviewRequired ?
          'GOAL_PENDING_OBSERVATION_INVALID' : 'GOAL_EXECUTION_UNCERTAIN');
        count += 1;
      }
      return { RecoveryRequired: count, Reconciled: reconciled };
    })
  });
}
