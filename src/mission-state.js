// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { storyPointValue, estimationRisk, revisedEstimate, resourceOutcome } from './mission-estimation.js';
import { runningResourceBlock, retryExhausted, validateWorkerEstimate } from './mission-resources.js';
import { inputDigest } from './mission-cli-input.js';

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { appendSynced, renameRetrying, writeSynced } from './mission-durable-io.js';

import { decideMissionUpdate, markMissionUpdateApplied } from './mission-control-requests.js';

const queues = new Map();

const safe = (id) => {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) throw new Error(`Invalid mission or task ID: ${id}`);
  return id;
};
const terminal = new Set(['SUCCESS', 'LOOP_DETECTED']);
const transitions = {
  PLANNED: ['CLAIMED', 'BLOCKED', 'LOOP_DETECTED'],
  CLAIMED: ['RUNNING', 'PLANNED', 'FAILED', 'PAUSED', 'INTERRUPTED'],
  RUNNING: ['REVIEW', 'FAILED', 'STUCK', 'PLANNED', 'PAUSED', 'INTERRUPTED'],
  REVIEW: ['INTEGRATION', 'SUCCESS', 'FAILED', 'PLANNED', 'PAUSED', 'INTERRUPTED'],
  INTEGRATION: ['SUCCESS', 'FAILED', 'STUCK'],
  FAILED: ['PLANNED', 'STUCK'],
  BLOCKED: ['PLANNED', 'STUCK'],
  STUCK: ['PLANNED'],
  PAUSED: ['PLANNED'],
  INTERRUPTED: ['PLANNED'],
  LOOP_DETECTED: [],
  SUCCESS: []
};

export const missionTask = ({ TaskID, ParentTaskID = null, Dependencies = [], Title, Description = '',
  AssignedProfileID = null, RequiredTier = null, Acceptance = {}, Kind = 'coding', SourcePaths, OwnerConstraints, StoryPoints, EstimationRisk, WorkerEstimate }) => ({
  TaskID: safe(TaskID), ParentTaskID: ParentTaskID === null ? null : safe(ParentTaskID),
  Dependencies: [...new Set(Dependencies.map(safe))], Title, Description, AssignedProfileID,
  RequiredTier, Acceptance, Kind, ...(SourcePaths ? { SourcePaths } : {}),
  ...(OwnerConstraints ? { OwnerConstraints } : {}),
  ...(storyPointValue(StoryPoints) ? {StoryPoints} : {}),
  ...(estimationRisk(EstimationRisk) ? {EstimationRisk} : {}),
  ...(WorkerEstimate ? {WorkerEstimate:validateWorkerEstimate(WorkerEstimate)} : {}), Status: 'PLANNED', WorkerID: null, ExecutionID: null,
  StartedAt: null, FinishedAt: null, Attempt: 0, GitBranch: null, GitWorktree: null,
  ExitCode: null, ResultArtifacts: [], Summary: null, FailureReason: null, LogPath: null,
  CurrentStep: null, Verification: null, Attempts: []
});

export const missionStore = (base, missionID) => {
  safe(missionID);
  const dir = join(base, missionID);
  const snapshot = join(dir, 'mission.json');
  const events = join(dir, 'events.jsonl');
  const enqueue = (fn) => {
    const previous = queues.get(dir) ?? Promise.resolve();
    const operation = previous.then(fn, fn);
    const guarded = operation.catch(() => {});
    queues.set(dir, guarded);
    guarded.finally(() => { if (queues.get(dir) === guarded) queues.delete(dir); }).catch(() => {});
    return operation;
  };
  const load = async () => JSON.parse(await readFile(snapshot, 'utf8'));
  const save = async (state, event) => {
    const next = join(dir, `mission.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeSynced(next, `${JSON.stringify(state, null, 2)}\n`);
      await renameRetrying(next, snapshot);
    } finally {
      await rm(next, { force: true }).catch(() => {});
    }
    await appendSynced(events, `${JSON.stringify(event)}\n`);
  };
  const change = (fn) => enqueue(async () => {
    const state = await load();
    const result = fn(state);
    const event = { At: new Date().toISOString(), MissionID: missionID, ...result };
    await save(state, event);
    return state;
  });
  return Object.freeze({
    missionID,
    directory: () => dir,
    load,
    create: async ({ Wish, Tasks = [], ResourceLimits = null, Estimation = null, PlanRecovery = null }) => {
      await mkdir(dir, { recursive: true });
      try { return await load(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const ids = new Set();
      for (const task of Tasks) {
        if (ids.has(task.TaskID)) throw new Error(`Duplicate task: ${task.TaskID}`);
        ids.add(task.TaskID);
      }
      const state = { MissionID: missionID, ProjectID: null, PromptID: null, Wish, OriginalPrompt: Wish,
        OriginalPromptSHA256: inputDigest(Wish), CreatedAt: new Date().toISOString(),
        UpdatedAt: new Date().toISOString(), StartedAt: null, FinishedAt: null,
        Status: 'PLANNED', Tasks: Tasks.map(missionTask),
        ...(ResourceLimits ? {ResourceLimits,ResourceUsage:{WorkerLaunches:0,TaskLaunches:{},PeakConcurrency:0}} : {}),
        ...(Estimation ? {Estimation} : {}), ...(PlanRecovery ? {PlanRecovery} : {}) };
      await writeSynced(snapshot, `${JSON.stringify(state, null, 2)}\n`, 'wx');
      await appendSynced(events, `${JSON.stringify({ At: state.CreatedAt, MissionID: missionID, Type: 'MISSION_CREATED' })}\n`);
      return state;
    },
    add: (tasks) => change((state) => {
      if (state.Status === 'SUCCESS') throw new Error('Mission already succeeded');
      for (const input of tasks) {
        if (state.Tasks.some((task) => task.TaskID === input.TaskID)) throw new Error(`Duplicate task: ${input.TaskID}`);
        if (input.ParentTaskID && !state.Tasks.some((task) => task.TaskID === input.ParentTaskID)) throw new Error(`Unknown parent: ${input.ParentTaskID}`);
        state.Tasks.push(missionTask(input));
      }
      state.UpdatedAt = new Date().toISOString();
      return { Type: 'TASKS_ADDED', TaskIDs: tasks.map((task) => task.TaskID) };
    }),
    beginFollowUp: ({ TaskID, sourceID, agentID, messageIDs, Description }) => change((state) => {
      if (state.Status !== 'SUCCESS') throw new Error('Mission is not completed');
      const source = state.Tasks.find((task) => task.TaskID === sourceID && task.Status === 'SUCCESS');
      if (!source?.GitWorktree || !source.AssignedProfileID || !/^WORKER-\d+$/.test(agentID) ||
        !source.Attempts?.some((attempt) => attempt.AgentID?.toUpperCase() === agentID)) {
        throw new Error('Follow-up requires a completed worker with a worktree');
      }
      if (!messageIDs.length || state.Tasks.some((task) => task.TaskID === TaskID ||
        task.FollowUpMessageIDs?.some((id) => messageIDs.includes(id)))) throw new Error('Duplicate or missing follow-up message');
      const task = missionTask({ TaskID, ParentTaskID: sourceID, Dependencies: [sourceID],
        Title: `Follow up ${agentID}`, Description, AssignedProfileID: source.AssignedProfileID,
        SourcePaths: source.SourcePaths, OwnerConstraints: source.OwnerConstraints,
        Acceptance: { artifacts: [], tests: [] } });
      state.Tasks.push({ ...task, GitWorktree: source.GitWorktree, GitBranch: source.GitBranch,
        RecipientAgentID: agentID, FollowUpOfTaskID: sourceID, FollowUpMessageIDs: [...messageIDs] });
      state.Status = 'PLANNED';
      state.FinishedAt = null;
      state.UpdatedAt = new Date().toISOString();
      return { Type: 'FOLLOW_UP_STARTED', TaskID, SourceTaskID: sourceID };
    }),
    controlUpdate: (request, access) => enqueue(async () => {
      safe(request.updateID);
      const state = await load();
      const at = new Date().toISOString();
      const { decision, existing } = decideMissionUpdate(state, request, access, at);
      if (!existing) {
        state.UpdatedAt = at;
        await save(state, { At: at, MissionID: missionID, Type: 'MISSION_CONTROL_DECISION', Decision: decision });
      }
      return decision;
    }),
    beginControlRun: (resumeID) => enqueue(async () => {
      const state = await load();
      const control = state.Control;
      if (!control?.PauseRequest && !resumeID) {
        if (control?.ExecutionBoundaryClosed) await save({ ...state, Control: { ...control, ExecutionBoundaryClosed: false } },
          { At: new Date().toISOString(), MissionID: missionID, Type: 'MISSION_EXECUTION_BOUNDARY_OPENED' });
        return true;
      }
      if (!resumeID || control?.ResumeRequest !== resumeID || state.Status !== 'PAUSED') return false;
      const at = new Date().toISOString();
      markMissionUpdateApplied(state, resumeID, at);
      state.Control = { Priority: control.Priority };
      state.Status = 'RUNNING';
      state.FinishedAt = null;
      state.UpdatedAt = at;
      await save(state, { At: at, MissionID: missionID, Type: 'MISSION_CONTROL_APPLIED', UpdateID: resumeID });
      return true;
    }),
    closeWorkerBoundary: () => enqueue(async () => {
      const state = await load();
      const at = new Date().toISOString();
      const control = state.Control ??= {};
      control.ExecutionBoundaryClosed = true;
      state.UpdatedAt = at;
      if (control.PauseRequest) {
        markMissionUpdateApplied(state, control.PauseRequest, at);
        state.Status = 'PAUSED';
        state.FinishedAt = at;
      }
      await save(state, { At: at, MissionID: missionID, Type: 'MISSION_WORKER_BOUNDARY_CLOSED',
        UpdateID: control.PauseRequest ?? null, Status: state.Status });
      return state;
    }),
    claim: (workerID, admit = () => true) => enqueue(async () => {
      const state = await load();
      if (state.Control?.PauseRequest || runningResourceBlock(state)) return null;
      if (state.ResourceLimits && state.Tasks.filter(row=>row.Kind!=='integration' &&
          ['CLAIMED','RUNNING','REVIEW'].includes(row.Status)).length>=state.ResourceLimits.MaxConcurrentWorkers) return null;
      const task = state.Tasks.filter((entry) => entry.Kind !== 'integration' && entry.Status === 'PLANNED' && !retryExhausted(state,entry) &&
        entry.Dependencies.every((id) => state.Tasks.find((other) => other.TaskID === id)?.Status === 'SUCCESS'))
        .sort((a, b) => (b.Priority ?? 0) - (a.Priority ?? 0)).find(admit);
      if (!task) return null;
      task.Status = 'CLAIMED';
      task.WorkerID = task.RecipientAgentID?.toLowerCase() ?? workerID;
      if (state.ResourceUsage) {
        state.ResourceUsage.WorkerLaunches++;
        const launches=state.ResourceUsage.TaskLaunches;
        Object.defineProperty(launches,task.TaskID,{value:(Object.hasOwn(launches,task.TaskID)?launches[task.TaskID]:0)+1,
          writable:true,enumerable:true,configurable:true});
        const active=state.Tasks.filter(row=>row.Kind!=='integration' && ['CLAIMED','RUNNING','REVIEW'].includes(row.Status)).length;
        state.ResourceUsage.PeakConcurrency=Math.max(state.ResourceUsage.PeakConcurrency,active);
      }
      state.UpdatedAt = new Date().toISOString();
      await save(state, { At: state.UpdatedAt, MissionID: missionID, Type: 'TASK_TRANSITION', TaskID: task.TaskID, Status: 'CLAIMED' });
      return { ...task };
    }),
    observeWorkerHealth: (taskID, executionID, health) => enqueue(async () => {
      const state = await load();
      const task = state.Tasks.find((entry) => entry.TaskID === taskID && entry.ExecutionID === executionID);
      if (!task || !['RUNNING', 'REVIEW'].includes(task.Status)) return;
      task.WorkerHealth = { ...health, ExecutionID: executionID };
      state.UpdatedAt = new Date().toISOString();
      await save(state, { At: state.UpdatedAt, MissionID: missionID, Type: 'WORKER_HEALTH',
        TaskID: taskID, ExecutionID: executionID, Health: task.WorkerHealth });
    }),
    patch: (taskID, fields, executionID = null) => change((state) => {
      const task = state.Tasks.find((entry) => entry.TaskID === taskID);
      if (!task) throw new Error(`Unknown task: ${taskID}`);
      if (executionID !== null && (task.ExecutionID !== executionID || task.Status !== 'RUNNING')) {
        throw new Error('WORKER_OBSERVATION_STALE');
      }
      if (task.Status === 'SUCCESS') throw new Error('Task already succeeded');
      for (const name of ['TaskID', 'Status', 'Dependencies', 'ParentTaskID', 'Verification', 'FollowUpMessageIDs']) {
        if (Object.hasOwn(fields, name)) throw new Error(`Task patch cannot change ${name}`);
      }
      Object.assign(task, fields);
      if (task.Attempts?.at(-1)?.Status === 'RUNNING') {
        for (const key of ['ProcessID', 'JobID', 'ProcessCreatedAt', 'ProcessMetadataPath', 'ProcessOutcome', 'Provider', 'RequestedModel', 'RequestedVariant', 'ReasoningEffort', 'CurrentStep']) {
          if (Object.hasOwn(fields, key)) task.Attempts.at(-1)[key === 'CurrentStep' ? 'LastConfirmedStep' : key] = fields[key];
        }
      }
      state.UpdatedAt = new Date().toISOString();
      return { Type: 'TASK_UPDATED', TaskID: taskID, Fields: Object.keys(fields) };
    }),
    setIdentity: (projectID, promptID, budgetUSD = null, mode = null) => change((state) => {
      if (budgetUSD !== null && !state.MissionBudget) state.MissionBudget = { LimitUSD: budgetUSD, SpentUSD: '0',
        ReservedUSD: '0', UnknownUSD: '0', RemainingUSD: budgetUSD };
      if (state.ProjectID && state.ProjectID !== projectID) throw new Error('Mission project cannot change');
      state.ProjectID = projectID;
      state.PromptID = promptID;
      if (mode) state.BudgetControlMode ??= mode;
      state.UpdatedAt = new Date().toISOString();
      return { Type: 'MISSION_IDENTITY', ProjectID: projectID, PromptID: promptID };
    }),
    setStatus: (status, {reason=null}={}) => change((state) => {
      if (!['PLANNED', 'RUNNING', 'PAUSING', 'PAUSED', 'RECOVERY_REQUIRED', 'RESUMING', 'SUCCESS', 'FAILED', 'STUCK'].includes(status)) throw new Error(`Invalid mission status: ${status}`);
      if (state.Status === 'SUCCESS') {
        if (status !== 'SUCCESS') throw new Error('Mission already succeeded');
        return { Type: 'MISSION_STATUS', Status: status };
      }
      if (['PAUSED', 'SUCCESS'].includes(status) && state.Tasks.some((task) => task.ProcessOutcome?.RecoveryRequired)) {
        status = 'RECOVERY_REQUIRED';
      }
      if (status === 'SUCCESS' && state.Tasks.some((task) => task.Status !== 'SUCCESS')) throw new Error('Mission has unfinished tasks');
      state.Status = status;
      if (reason) state.FailureReason=reason;
      else if (status==='SUCCESS') delete state.FailureReason;
      if (status === 'RUNNING') { state.StartedAt ??= new Date().toISOString(); state.FinishedAt = null; }
      if (['SUCCESS', 'FAILED', 'STUCK', 'PAUSED', 'RECOVERY_REQUIRED'].includes(status)) state.FinishedAt = new Date().toISOString();
      state.UpdatedAt = new Date().toISOString();
      return { Type: 'MISSION_STATUS', Status: status };
    }),
    recordEstimation: reason => enqueue(async ()=>{
      const state=await load();
      const estimate=revisedEstimate(state,reason);
      if (!estimate) return;
      state.Estimation.Revisions.push(estimate);
      await save(state,{At:estimate.At,MissionID:missionID,Type:'MISSION_ESTIMATION_UPDATED',Reason:estimate.Reason});
    }),
    recordResourceOutcome: () => change(state=>{
      state.ResourceOutcome=resourceOutcome(state);
      return {Type:'MISSION_RESOURCE_OUTCOME',Status:state.Status};
    }),
    pause: (reason = 'OWNER_SHUTDOWN', resourceLimited = false) => change((state) => {
      if (state.Status === 'SUCCESS') throw new Error('Mission already succeeded');
      const now = new Date().toISOString();
      for (const task of state.Tasks.filter((item) => ['CLAIMED', 'RUNNING', 'REVIEW', 'INTEGRATION'].includes(item.Status))) {
        task.Status = 'PAUSED'; task.FinishedAt = now; task.FailureReason = reason;
        const attempt = task.Attempts?.at(-1);
        if (attempt?.Status === 'RUNNING') { attempt.Status = 'CANCELLED'; attempt.FinishedAt = now;
          attempt.DurationMs = Math.max(0, Date.parse(now) - Date.parse(attempt.StartedAt));
          attempt.StopReason = reason; }
      }
      state.Status = state.Tasks.some((task) => task.ProcessOutcome?.RecoveryRequired || task.GitRecoveryRequired) ?
        'RECOVERY_REQUIRED' : resourceLimited ? 'PARTIAL' : 'PAUSED';
      if (resourceLimited) state.FailureReason=reason;
      state.UpdatedAt = now; state.FinishedAt = now;
      return { Type: resourceLimited?'MISSION_RESOURCE_LIMIT':'MISSION_PAUSED', Status:state.Status, Reason:reason };
    }),
    markInterrupted: (verifiedOutcomes = new Map()) => change((state) => {
      if (state.Status === 'SUCCESS') throw new Error('Mission already succeeded');
      const now = new Date().toISOString();
      for (const task of state.Tasks.filter((item) => ['CLAIMED', 'RUNNING', 'REVIEW', 'INTEGRATION'].includes(item.Status))) {
        task.Status = 'INTERRUPTED'; task.FinishedAt = now; task.FailureReason = 'UNEXPECTED_SHUTDOWN';
        const verified = verifiedOutcomes.get(task.TaskID);
        if (task.WorkerHealth || verified) task.WorkerHealth = { ...task.WorkerHealth,
          State: verified ? 'LOST' : 'RECOVERY_REQUIRED', Reason: verified?.RecoveryVerification ?? 'CONTROLLER_LOST',
          ObservedAt: now };
        if (verified) task.ProcessOutcome = verified;
        else if (task.ProcessOutcome) task.ProcessOutcome = { ...task.ProcessOutcome, State: 'EXITED',
          FailureStage: 'CONTROLLER_RECOVERY', ErrorCode: 'RECOVERY_REQUIRED', TerminationReason: 'CONTROLLER_LOST',
          CleanupVerified: false, RecoveryRequired: true };
        const attempt = task.Attempts?.at(-1);
        if (attempt?.Status === 'RUNNING') { attempt.Status = 'INTERRUPTED'; attempt.FinishedAt = now;
          attempt.DurationMs = Math.max(0, Date.parse(now) - Date.parse(attempt.StartedAt));
          attempt.FailureReason = 'UNEXPECTED_SHUTDOWN'; attempt.ProcessOutcome = task.ProcessOutcome ?? null; }
      }
      state.Status = 'RECOVERY_REQUIRED'; state.UpdatedAt = now; state.FinishedAt = now;
      return { Type: 'RECOVERY_REQUIRED' };
    }),
    transition: (taskID, status, patch = {}) => change((state) => {
      if (status === 'CLAIMED' && state.Control?.PauseRequest) throw new Error('MISSION_CONTROL_PAUSED');
      const task = state.Tasks.find((entry) => entry.TaskID === taskID);
      if (!task) throw new Error(`Unknown task: ${taskID}`);
      if (!transitions[task.Status]?.includes(status)) throw new Error(`Invalid transition ${task.Status} -> ${status}`);
      if (status === 'SUCCESS' && !(patch.Verification?.Artifacts && patch.Verification?.Tests && patch.Verification?.Reviewer)) {
        throw new Error('SUCCESS requires artifact, test and reviewer verification');
      }
      if (status === 'CLAIMED' && task.Dependencies.some((id) => state.Tasks.find((entry) => entry.TaskID === id)?.Status !== 'SUCCESS')) {
        throw new Error(`Dependencies incomplete: ${taskID}`);
      }
      Object.assign(task, patch, { Status: status });
      if (status === 'RUNNING') { task.StartedAt = new Date().toISOString(); task.Attempt += 1;
        delete task.WorkerHealth;
        task.Attempts ??= [];
        task.Attempts.push({ ExecutionID: task.ExecutionID, AgentID: task.WorkerID, ParentAgentID: null,
          Role: 'WORKER', TaskID: task.TaskID, Attempt: task.Attempt, Status: 'RUNNING',
          StartedAt: task.StartedAt, FinishedAt: null, DurationMs: null, FailureReason: null }); }
      if (terminal.has(status) || ['REVIEW', 'FAILED', 'STUCK'].includes(status)) {
        const finished = new Date().toISOString();
        if (status !== 'REVIEW') task.FinishedAt = finished;
        const attempt = task.Attempts?.at(-1);
        if (attempt && ['RUNNING', 'SUCCESS'].includes(attempt.Status)) {
          attempt.Status = status === 'FAILED' ? 'FAILED' : status === 'STUCK' ? 'INTERRUPTED' : 'SUCCESS';
          attempt.FinishedAt ??= finished;
          attempt.DurationMs = Math.max(0, Date.parse(attempt.FinishedAt) - Date.parse(attempt.StartedAt));
          attempt.FailureReason = status === 'FAILED' ? task.FailureReason : null;
        }
      }
      state.UpdatedAt = new Date().toISOString();
      return { Type: 'TASK_TRANSITION', TaskID: taskID, Status: status };
    }),
    recordInterruptedDispatch: receipt => change(state => {
      const task=state.Tasks.find(task=>task.TaskID===receipt.TaskID);
      if (state.InterruptedDispatchRecovery || state.Status!=='FAILED' || task?.ExecutionID!==receipt.ExecutionID ||
          receipt.TurnStatus!=='interrupted' || receipt.ChargeState!=='UNKNOWN')
        throw new Error('Interrupted dispatch receipt does not bind to the current failed task');
      state.InterruptedDispatchRecovery=receipt;
      state.WorkerExecutionPolicy=receipt.WorkerExecutionPolicy;
      return {Type:'INTERRUPTED_DISPATCH_RECONCILED',Receipt:receipt};
    }),
    acceptRecoveredWorker: (taskID, fact, manifest, seal) => change((state) => {
      const task = state.Tasks.find(entry => entry.TaskID === taskID);
      if (state.Status !== 'RECOVERY_REQUIRED' || task?.Status !== 'FAILED' || !task.GitRecoveryRequired ||
          task.ExecutionID !== fact.SourceExecutionID || task.Attempt !== fact.SourceAttempt ||
          task.Commitment?.CommitmentID !== fact.CommitmentID || manifest.ManifestSHA256 !== fact.ManifestSHA256 ||
          !seal.Complete || seal.Dirty || seal.HEAD !== fact.Commit)
        throw new Error('Recovered acceptance no longer binds to the failed execution');
      Object.assign(task, { Status:'SUCCESS', ExitCode:0, FailureReason:null, RecoveryAcceptance:fact,
        Verification:{Artifacts:true,Tests:true,Reviewer:true}, EvidenceManifest:manifest,
        VerifiedEvidence:{ManifestID:manifest.ManifestID,SHA256:manifest.ManifestSHA256,
          CodeSHA:manifest.CodeSHA,WorktreeFingerprint:manifest.WorktreeFingerprint,
          AcceptedHead:seal.HEAD,AcceptedFingerprint:seal.Fingerprint} });
      delete task.GitRecoveryRequired;
      const requeued = [];
      for (const item of state.Tasks) {
        if (item.Status !== 'BLOCKED' || item.FailureReason !== 'DEPENDENCY_FAILED') continue;
        if (!item.Dependencies.every(id => ['SUCCESS','PLANNED'].includes(state.Tasks.find(t=>t.TaskID===id)?.Status))) continue;
        item.Status = 'PLANNED'; item.FailureReason = null; delete item.BlockedBy;
        requeued.push(item.TaskID);
      }
      state.UpdatedAt = new Date().toISOString();
      return { Type:'RECOVER_INTERRUPTED_WORKER_ACCEPTANCE', TaskID:taskID, Status:'SUCCESS',
        Recovery:fact, Requeued:requeued };
    }),
    recover: ({ taskID = null } = {}) => change((state) => {
      const recovered = [];
      for (const task of state.Tasks) if ((!taskID || task.TaskID === taskID) &&
        ['CLAIMED', 'RUNNING', 'REVIEW', 'INTEGRATION', 'PAUSED', 'INTERRUPTED', 'FAILED', 'STUCK'].includes(task.Status)) {
        const attempt = task.Attempts?.at(-1);
        if (attempt?.Status === 'RUNNING') { attempt.Status = 'INTERRUPTED';
          attempt.FinishedAt = new Date().toISOString();
          attempt.DurationMs = Math.max(0, Date.parse(attempt.FinishedAt) - Date.parse(attempt.StartedAt));
          attempt.FailureReason = 'RECOVERED_AFTER_RESTART'; }
        task.Status = 'PLANNED';
        task.WorkerID = null;
        task.ExecutionID = null;
        task.FailureReason = 'RECOVERED_AFTER_RESTART';
        delete task.GitRecoveryRequired;
        recovered.push(task.TaskID);
      }
      state.UpdatedAt = new Date().toISOString();
      return { Type: 'RECOVERED', TaskIDs: recovered };
    })
  });
};
