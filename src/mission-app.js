// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { modelDispatch } from './goal-model-dispatch.js';
import { modelReputation } from './model-reputation.js';
import { profileDisabled } from './model-execution-policy.js';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { recoverS01Plan, matchesPublishedPlan } from './s01-recovered-plan.js';
import { s01ExecutionPlanDigest } from './s01-run-authorization.js';
import { s01Mission, s01ThirdMissionID, s01FifthMissionID, s01SixthMissionID, s01SeventhMissionID, recoveredS01, s01PlanningAttempts, s01RequiredRuns } from './s01-planning-contract.js';
import { missionBudgetArtifacts, recordedBudgetView } from './mission-execution-budget.js';
import { calibrateMissionForecast } from './mission-calibration.js';
import { estimateHistory, missionEstimate } from './mission-estimation.js';
import { resourceTimeSignal, runningResourceBlock, retryExhausted, workerExecutionDeadline } from './mission-resources.js';
import { missionStore } from './mission-state.js';
import { missionTree } from './mission-tree.js';
import { missionSupervisor } from './mission-supervisor.js';
import { projectRegistry, requireProjectID } from './mission-projects.js';
import { promptHistory, missionPrompts } from './mission-prompts.js';
import { missionScheduler, workerCapacity } from './mission-scheduler.js';
import { missionQueueJournal } from './mission-queue-journal.js';
import { processRegistry } from './mission-process-registry.js';
import { missionWorkers } from './mission-workers.js';
import { missionWorktrees, taskCommitRange } from './mission-worktrees.js';
import { candidateIntegration } from './mission-candidate.js';
import { missionIntegration } from './mission-integration.js';
import { missionExecutor, commitMissionWorktree, workerPrompt, acceptancePlan } from './mission-executor.js';
import { acceptedEvidenceFindings, commitmentAcceptance, dependencyDriftDiagnostics, deriveCommitment, finalReviewBinding, worktreeHead } from './mission-commitments.js';
import { appendDenial, insideWorktree, latestSnapshot, readExecutionJournal, readOperationJournal, recordOperation, trustedTestResults,
  worktreeState } from './mission-evidence.js';
import { missionCouncil } from './mission-council.js';
import { councilApiInvoke } from './mission-council-invoke.js';
import { missionSupervisorRuntime } from './mission-supervisor-runtime.js';
import { missionLock } from './mission-lock.js';
import { selectJinkaProfile, validateJinkaConfig } from './jinka-config.js';
import { missionQuota } from './mission-quota.js';
import { missionDeadline, timeLimitSignal } from './mission-budget-limits.js';
import { ownerUnlimitedModel } from './mission-budget-governance.js';
import { DEFAULT_MISSION_BUDGET_USD, missionBudgetLedger, budgetNotConfigured, reserveProviderRequest, reserveWorkerExecution } from './mission-budget-ledger.js';
import { goalReservationPending, goalReservationSettled } from './goal-resource-accounting.js';
import { authorityDescriptor, defaultAuthorityPath, writeAuthority } from './mission-budget-authority.js';
import { applyProfileOperations, readProfileOperations } from './mission-profile-operations.js';
import { projectContextStore, promptTemplates, templateByID } from './mission-onboarding.js';
import { projectMemoryStore } from './mission-project-memory.js';
import { missionChat } from './mission-chat.js';
import { aiTeamSnapshot, saveAiTeam } from './ai-team.js';
import { readAiTeamConnectionCatalog } from './ai-team-connection-catalog.js';
import { createAiTeamProbes } from './ai-team-readiness.js';
import { loadAiTeamEvidence } from './ai-team-evidence.js';
import { missionOutputStore } from './mission-output.js';
import { inspectWorktree, listMissionCheckpoints, missionCheckpointStore } from './mission-checkpoint-store.js';
import { agentInbox, runtimeMessageCapability } from './mission-agent-inbox.js';
import { gitRecoveryError, pendingGitOperations, reconcileGitOperations } from './mission-git-operations.js';
import { recoverWorkerAcceptance } from './mission-worker-acceptance-recovery.js';
import { readCodexInterruptedTurn } from './codex-interrupted-turn.js';
import { codexTurnModel } from './screenplay-plan-provenance.js';
import { workerContext } from './mission-context.js';
import { activeWorker, commandAuthorization, workerAuthority, workerControlPolicyVersion, workerSignalTypes } from './mission-agent-authority.js';
import { controllerLocation, workerControllerClient } from './mission-controller.js';
import { localOwner, verifyTaskScope } from './mission-control-requests.js';
import { supervisorExecutions } from './mission-supervisor-executions.js';
import { processHost } from './platform/process-host.js';
import { engineeringBacklog } from './mission-engineering-backlog.js';

export const jinkaApplication = (config, configPath, { supervisorAdapter = null, supervisorAdapterFactory = null,
  executor = null, reviewer = null, councilInvoke = null, councilInvokeFactory = null, chatInvoke = null,
  quota = null, commitments = undefined, onEvent = () => {}, requireQuotaCommitment = false, connectors = null,
  readTeamConnections = null } = {}) => {
  const path = (name) => resolve(dirname(configPath), config.runtime[name]);
  const reputation = modelReputation(path('missions'),config.modelReputationRules);
  const profileOperations = readProfileOperations(configPath);
  const teamProbes = createAiTeamProbes();
  const connectionCatalogFile = process.env.JINKA_AI_TEAM_PROFILES;
  const connectionCatalogReader = readTeamConnections ?? (() => readAiTeamConnectionCatalog(connectionCatalogFile));
  const aiTeam = async () => {
    const [probes, history, connections] = await Promise.all([
      teamProbes(config), loadAiTeamEvidence(), connectionCatalogReader()
    ]);
    return aiTeamSnapshot({ ...config, profiles: applyProfileOperations(config.profiles, profileOperations) },
      { probes, history, connections });
  };
  const projects = projectRegistry(config);
  const grant = config.controller?.CandidateGrant;
  const candidateFor = project => grant && project?.ProjectID === grant.ProjectID ?
    candidateIntegration(grant,project,resolve(dirname(configPath),'..'),join(path('worktrees'),project.ProjectID)) : null;
  let configWrites = Promise.resolve();
  const runningPlanningEnabled = config.supervisor.enabled;
  let planningRestartPending = false;
  const contexts = projectContextStore(path('projectData'));
  const memories = projectMemoryStore(path('projectData'), { checkpoint: (projectID, missionID, sha256) => checkpoint(projectID, missionID).load(sha256) });
  const retrieveProjectMemory = (project, options) => memories.retrieve(project,
    { ...options, limit: 24, strictConstraints: true });
  const authority = config.controller?.enabled && config.controller.agentCommands === true ? workerAuthority() : null;
  const workerAddress = authority && controllerLocation(config, configPath).address;
  const queueJournal = missionQueueJournal(join(path('projectData'), 'scheduler-queue.jsonl'));
  const heldQueue = new Map();
  const processes = processRegistry();
  const memoryQuota = quota ?? missionQuota(config.controller?.maxWorkerRuns ?? null,
    config.controller?.maxDirectApiRequests ?? null, config.controller?.deepseekBudget ?? null);
  const budgetPolicy = config.controller?.budgetLedger;
  const budget = budgetPolicy ? missionBudgetLedger(resolve(dirname(configPath), budgetPolicy.path), budgetPolicy,
    { defaultMissionBudgetUSD: DEFAULT_MISSION_BUDGET_USD, requireQuotaCommitment,
      defaultBudgetControlMode:config.controller.defaultBudgetControlMode ?? 'EXTERNAL' }) : null;
  if (budget && supervisorAdapter) throw new Error('SUPERVISOR_ADAPTER_UNTRUSTED');
  if (budget && councilInvoke) throw new Error('COUNCIL_ADAPTER_UNTRUSTED');
  const accounting = budget ? Object.freeze({
    reserve: (profileID) => memoryQuota.reserve(profileID,{ unlimited: Boolean(ownerUnlimitedModel(budgetPolicy,
      config.profiles.find(profile => profile.ProfileID === profileID))) }),
    record: (usage) => memoryQuota.record(usage),
    reserveDirectRequest: async (request) => reserveProviderRequest(budget, { ...request,
      profile: config.profiles.find(profile => profile.ProfileID === request.ProfileID &&
        profile.EndpointProfile === request.endpointProfile) }, {
      inputTokensPerByteCeiling: budgetPolicy.inputTokensPerByteCeiling,
      endpointProfile: request.endpointProfile }),
    reserveWorker: (request) => reserveWorkerExecution(budget, request),
    admission: budget.admission,
    dispatch: budget.dispatch,
    status: () => memoryQuota.status()
  }) : config.controller?.enabled ? Object.freeze({ ...memoryQuota,
    reserveDirectRequest: () => { throw new Error('BUDGET_LEDGER_NOT_CONFIGURED'); } }) : memoryQuota;
  let publishedAuthority = null;
  const authorityPath = budget ? (config.controller?.authorityPath
    ? resolve(dirname(configPath), config.controller.authorityPath) : defaultAuthorityPath()) : null;
  const budgetStatus = async () => budget ? { ...(await budget.status()), SecurityDomain: 'MANAGED',
    Authority: publishedAuthority, AuthorityPath: authorityPath, Controller: { PID: process.pid,
      InstanceIdentity: config.controller.instanceIdentity, Metadata: resolve(dirname(configPath),
        config.controller.metadata) } } : { ...budgetNotConfigured(), SecurityDomain: 'NOT_CONFIGURED',
    AuthorityPath: null, Controller: { PID: process.pid, InstanceIdentity: config.controller.instanceIdentity } };
  const uncertainRequests = (missionID) => [...(budget?.replay().values() ?? [])].filter((record) =>
    record.MissionID === missionID && ['SENT', 'UNKNOWN'].includes(record.State));
  const budgetLimits = async (missionID) => ({
    ...(budget ? await budget.limits(missionID) : { Configured: false, GlobalBudget: 'NOT_CONFIGURED',
      DefaultMissionBudgetUSD: DEFAULT_MISSION_BUDGET_USD,
      MissionBudget: missionID ? (await mission(missionID).load().catch(() => null))?.MissionBudget ?? null : null }),
    FactoryMissionBudgetUSD: DEFAULT_MISSION_BUDGET_USD,
    ProviderReadiness: Object.fromEntries((await aiTeam()).profiles.map(profile =>
      [profile.ProfileID, profile.Enabled === false ? 'DISABLED' : profile.Eligible === true ? 'READY' : 'BLOCKED']))
  });
  const saveBudgetLimits = (limits, version) => {
    if (!budget) throw new Error('BUDGET_LEDGER_NOT_CONFIGURED');
    return budget.updateLimits(limits, version, 'LOCAL_AUTHENTICATED_OWNER');
  };
  const publishBudgetAuthority = async () => {
    if (!budget) return null;
    const status = await budget.status();
    publishedAuthority = authorityDescriptor({ installationID: config.controller.instanceIdentity,
      budgetID: status.BudgetID, policyVersion: status.PolicyVersion, ledgerPath: resolve(dirname(configPath), budgetPolicy.path),
      configPath, metadataPath: resolve(dirname(configPath), config.controller.metadata),
      controllerPID: process.pid, controllerStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() });
    await writeAuthority(authorityPath, publishedAuthority);
    return publishedAuthority;
  };
  const chatAdmission = budget ? async ({ profile, ProjectID, ExecutionID, AttemptID }) =>
    reserveWorkerExecution(budget, {
      ExecutionID, AttemptID, IdempotencyKey: AttemptID, ProjectID, Provider: profile.Provider,
      ProfileID: profile.ProfileID, RequestedModel: profile.ModelID, profile }) : null;
  const chat = missionChat(config, path('projectData'), chatInvoke ? { invoke: chatInvoke, admit: chatAdmission,
    security: budget ? budget.dispatch : null } : { admit: chatAdmission, security: budget ? budget.dispatch : null });
  const adapter = supervisorAdapterFactory && budget ? supervisorAdapterFactory(accounting.admission) : supervisorAdapter;
  const requireWorkerIsolation = () => {
    if (!executor && (process.platform !== 'win32' || ![undefined, 'job-object'].includes(config.agent.processContainment))) {
      throw new Error('CONTAINMENT_UNAVAILABLE: autonomous mission workers require mandatory process isolation');
    }
  };
  const supervisor = missionSupervisor(config, adapter ?? (config.supervisor.enabled
    ? missionSupervisorRuntime(config, { outputBase: path('missions'), admission: budget ? {
      direct: (request) => accounting.reserveDirectRequest(request),
      worker: (request) => accounting.reserveWorker(request),
      dispatch: accounting.dispatch,
      maxOutputTokens: budgetPolicy.maxOutputTokensPerRequest } : null }) : null),
  { maxTasks: config.mission.maxTasks, maxDepth: config.mission.maxDepth, beforePlan: requireWorkerIsolation,
    reputation: context=>new Map(reputation.report(config.profiles,context).map(row=>[row.ProfileID,row])),
    routingAuthority: async missionID => {
      if (!budget) return null;
      const eligible=new Set();
      for (const profile of config.profiles.filter(row=>!profileDisabled(row) && row.Enabled!==false &&
        row.AuthStatus==='CONFIRMED' && row.Availability==='AVAILABLE' && row.Tier!=='UNRATED')) {
        if ((await budget.routePreflight(missionID,[profile],1)).Allowed) eligible.add(profile.ProfileID);
      }
      return eligible;
    } });
  const verifiedExecutions=id=>new Set(budget && !executor && !reviewer ? budget.usage(id).Calls.filter(call=>
    call.State==='SETTLED' && call.Provider!=='local' && call.InputTokens!=null).map(call=>call.ExecutionID) : []);
  const prompts = missionPrompts(projects, path('missions'), path('projectData'), supervisor,
    { defaultBudgetControlMode:config.controller?.defaultBudgetControlMode ?? 'EXTERNAL',
      bindLimits: budget?.bindLimits, configureGovernance: budget?.configureGovernance, defaultMissionBudgetUSD: DEFAULT_MISSION_BUDGET_USD, resourceConfig:config, retrieveProjectMemory,
      estimateHistory:async (projectID,tasks,resourceLimits)=>{
        const Reference=await estimateHistory(path('missions'),projectID,tasks,verifiedExecutions);
        return {Initial:missionEstimate(tasks,resourceLimits,Reference),Reference,Revisions:[]};
      }, autoIntegrate: (project) =>
      Boolean(candidateFor(project)) || project.IntegrationPolicy === 'verified-auto' && config.mission.autoMerge });
  const actualExecutor = executor ?? missionExecutor(config, { quota: accounting, connectors });
  const accepted = reviewer ?? commitMissionWorktree;
  const commitmentPolicy = commitments === undefined ? config.commitments : commitments;
  const commitmentsEnabled = commitmentPolicy?.enabled === true ? Object.freeze({
    billing: commitmentPolicy.billing ?? 'LOCAL',
    budgetReservationID: commitmentPolicy.budgetReservationID ?? null,
    reviewer: commitmentPolicy.reviewer ?? { AgentID: 'integrator', Role: 'REVIEWER' }
  }) : null;
  const admission = commitmentsEnabled ? (task, tree, baseCommit, runner) => {
    const derived = deriveCommitment({ mission: { MissionID: task.missionID, ProjectID: task.projectID },
      task: { ...task, GitWorktree: tree.path }, attempt: task.attempt, billing: commitmentsEnabled.billing,
      budgetReservationID: runner?.ReservationID ?? commitmentsEnabled.budgetReservationID, baseCommit });
    if (!derived.Ok) throw new Error(`COMMITMENT_REFUSED: ${derived.Reason}`);
    return derived.Commitment;
  } : null;
  const mission = (id) => missionStore(path('missions'), id);
  const followUpPending = new Set();
  const controlScheduling = new Set();
  const signals = (store) => agentInbox(store.directory(), 'MISSION');
  const signalEvent = (store, message, executionID, eventType) =>
    missionOutputStore(join(store.directory(), 'output.jsonl')).append({ MissionID: message.MissionID,
      TaskID: message.TaskID, ExecutionID: executionID, EventType: eventType, Provenance: 'controller',
      Payload: { MessageID: message.MessageID, InboxSequence: message.Sequence } });
  const checkpointBase = join(dirname(path('missions')), 'checkpoints');
  const checkpoint = (projectID, id) => missionCheckpointStore(checkpointBase, projectID, id);
  const budgetArtifacts=missionBudgetArtifacts();
  const saveCheckpoint = async (state) => {
    if (!state.ProjectID) return null;
    const original = state.PromptID ? await promptHistory(path('projectData'), state.ProjectID).show(state.PromptID) : null;
    const events = await recoveryOutput(mission(state.MissionID));
    const git = await Promise.all(state.Tasks.map(inspectWorktree));
    const snapshot = { MissionID: state.MissionID, ProjectID: state.ProjectID,
      OriginalPrompt: original?.OriginalPrompt ?? null, Status: state.Status,
      CreatedAt: state.CreatedAt, StartedAt: state.StartedAt, FinishedAt: state.FinishedAt,
      UpdatedAt: state.UpdatedAt, SupervisorProfile: config.supervisor.profileID,
      ...(state.PlanRecovery ? {PlanRecovery:state.PlanRecovery} : {}),
      Tasks: state.Tasks, Control: state.Control, ControlUpdates: state.ControlUpdates,
      ResourceLimits:state.ResourceLimits,ResourceUsage:state.ResourceUsage,ResourceOutcome:state.ResourceOutcome,Estimation:state.Estimation,
      SupervisorExecutions: await supervisorExecutions(mission(state.MissionID).directory()).replay(),
      Git: git.filter(Boolean), LastEventSequence: events?.at(-1)?.Sequence ?? null,
      Progress: { Completed: state.Tasks.filter((task) => task.Status === 'SUCCESS').length,
        Total: state.Tasks.length } };
    if (state.ResourceLimits) {
      const usage=budget?.usage(state.MissionID);
      const profile=id=>config.profiles.find(row=>row.ProfileID===id);
      const candidate=Boolean(grant && state.MissionID===grant.MissionID);
      await budgetArtifacts(mission(state.MissionID).directory(),state,{
        supervisor:snapshot.SupervisorExecutions.findLast(row=>row.Phase==='DECOMPOSITION'),
        profile:profile(state.Tasks.find(task=>task.Kind!=='integration')?.AssignedProfileID),profiles:config.profiles,
        governance:usage?.BudgetPolicy,currency:budgetPolicy?.Currency ?? (budgetPolicy?'USD':null),
        configuredResources:config.multiMission.WorkerResources,usage,events,
        calibrate:candidate ? null : (value,baseline)=>calibrateMissionForecast(path('missions'),value,baseline,verifiedExecutions)
      });
    }
    return checkpoint(state.ProjectID, state.MissionID).save(snapshot);
  };
  const recovery = async () => (await listMissionCheckpoints(checkpointBase))
    .filter((item) => item.snapshot && ['PAUSED', 'RECOVERY_REQUIRED', 'RESUMING'].includes(item.snapshot.Status))
    .map(({ manifest, snapshot }) => ({ ProjectID: snapshot.ProjectID, MissionID: snapshot.MissionID,
      Status: snapshot.Status, LastCheckpointAt: manifest.SavedAt,
      CompletedTasks: snapshot.Tasks.filter((task) => task.Status === 'SUCCESS').length,
      InterruptedTasks: snapshot.Tasks.filter((task) => ['INTERRUPTED', 'PAUSED'].includes(task.Status)).length,
      RemainingTasks: snapshot.Tasks.filter((task) => task.Status !== 'SUCCESS').length,
      AgentExecutions: snapshot.Tasks.flatMap((task) => task.Attempts ?? []).length,
      Worktrees: snapshot.Git?.length ?? 0 }))
    .concat([...heldQueue.values()].map((entry) => ({ ProjectID: entry.ProjectID, MissionID: entry.MissionID,
      Status: 'QUEUED', LastCheckpointAt: entry.At, CompletedTasks: 0, InterruptedTasks: 0, RemainingTasks: null,
      AgentExecutions: 0, Worktrees: 0, HeldSinceRestart: true })));
  const restoreQueue = async () => {
    for (const entry of await queueJournal.pending()) {
      let state;
      try { state = await mission(entry.MissionID).load(); } catch { state = null; }
      if (!state) { await queueJournal.removed(entry.MissionID, 'MISSING_MISSION'); continue; }
      if (['SUCCESS', 'FAILED', 'STUCK'].includes(state.Status)) { await queueJournal.removed(entry.MissionID, `TERMINAL_${state.Status}`); continue; }
      if (entry.FollowUp && !state.Tasks.some((task) => task.TaskID === entry.TaskID && task.FollowUpOfTaskID)) {
        await queueJournal.removed(entry.MissionID, 'FOLLOW_UP_NOT_COMMITTED'); continue;
      }
      heldQueue.set(entry.MissionID, entry);
    }
  };
  const recoveryOutput = async (store) => {
    const events = await readExecutionJournal(join(store.directory(), 'output.jsonl'), { strict: true });
    return events.some((event) => event?.Corrupt) ? null : events;
  };
  const requireReconciledGit = async (store, reconcile = false) => {
    const [uncertain] = await (reconcile ? reconcileGitOperations : pendingGitOperations)(store.directory());
    if (uncertain) throw gitRecoveryError(uncertain);
  };
  const unsettledDispatch = async (id) => {
    const journal = await readOperationJournal(mission(id).directory());
    const pending = Object.values(journal.Operations).filter((entry) => ['STARTED', 'UNCERTAIN'].includes(entry.State));
    const state = await mission(id).load().catch(()=>null);
    const receipt = state?.InterruptedDispatchRecovery;
    const authorized = id===s01SeventhMissionID && grant?.MissionID===id && grant.ProjectID===state?.ProjectID &&
      receipt?.TurnStatus==='interrupted';
    const reconciled = record => authorized && record.MissionID===id && record.ExecutionID===receipt.ExecutionID &&
      (record.OperationType==='PROVIDER_DISPATCH' ? record.OperationID===receipt.DispatchOperationID :
        record.State==='UNKNOWN' && record.RequestID===receipt.RequestID && record.BillingClass==='CLI_SUBSCRIPTION');
    if (journal.Findings.length > 0 || uncertainRequests(id).some(record=>!reconciled(record)) ||
      pending.some((entry) => entry.OperationType === 'PROVIDER_DISPATCH' && !reconciled(entry)))
      return 'provider dispatch needs reconciliation';
    if (pending.some((entry) => entry.OperationType === 'LOCAL_TEST_PROCESS')) return 'local verification needs reconciliation';
    return null;
  };
  const requireSettledBudget = async (id) => {
    const reason = await unsettledDispatch(id);
    if (reason) throw new Error('RECOVERY_REQUIRED: ' + reason);
  };
  const confirmStoppedWorkers = async (state) => {
    const host = processHost();
    const verified = new Map();
    if (host.platform !== 'windows') return verified;
    for (const task of state.Tasks) {
      if (!['CLAIMED', 'RUNNING', 'REVIEW', 'INTEGRATION'].includes(task.Status)) continue;
      const execution = task.Attempts?.at(-1)?.ExecutionID;
      if (!execution) continue;
      const ownership = task.WorkerHealth?.Ownership;
      if (task.WorkerHealth?.Phase === 'TEST' && !ownership) continue;
      const candidates = new Map();
      for (const record of [ownership, task.ProcessOutcome]) {
        const id = record?.ExecutionID;
        if (record?.JobID && (id === execution || id?.startsWith(execution + '-test-'))) candidates.set(id, record);
      }
      const observations = await Promise.all([...candidates.values()].map((record) => host.recover(record)));
      if (observations.length && observations.every((record) => record.State === 'CONFIRMED_LOST')) {
        verified.set(task.TaskID, observations[0].Outcome);
      }
    }
    return verified;
  };
  const recoverSessionState = async () => {
    if (budget) await budget.recover();
    for (const item of await listMissionCheckpoints(checkpointBase)) {
      if (!item.snapshot) continue;
      const store = mission(item.snapshot.MissionID);
      const release = await missionLock(store.directory()).acquire().catch((error) => {
        if (!['MISSION_OWNED', 'ENOENT'].includes(error.code)) throw error;
        return null;
      });
      if (!release) continue;
      try {
        try {
          await supervisorExecutions(store.directory()).recover();
        } catch (error) {
          if (error.code !== 'CORRUPT_SUPERVISOR_JOURNAL') throw error;
          const state = await store.load();
          if (['RUNNING', 'PAUSING', 'RESUMING'].includes(state.Status)) {
            await store.markInterrupted(await confirmStoppedWorkers(state));
            await checkpoint(state.ProjectID, state.MissionID).saveReport({
              MissionID: state.MissionID, ProjectID: state.ProjectID, Status: 'RECOVERY_REQUIRED',
              RecoveredAt: new Date().toISOString(), FailureReason: error.code });
          }
          continue;
        }
        if (item.snapshot.Status === 'SUCCESS') continue;
        try { await requireReconciledGit(store, true); } catch (error) {
          if (!error.gitRecoveryRequired) throw error;
          if ((await store.load()).Status !== 'SUCCESS') {
            await store.markInterrupted(await confirmStoppedWorkers(await store.load()));
            await saveCheckpoint(await store.load());
            await checkpoint(item.snapshot.ProjectID, item.snapshot.MissionID).saveReport({
              MissionID: item.snapshot.MissionID, ProjectID: item.snapshot.ProjectID, Status: 'RECOVERY_REQUIRED',
              RecoveredAt: new Date().toISOString(), FailureReason: error.message });
          }
          continue;
        }
        if (!['RUNNING', 'PAUSING', 'RESUMING'].includes(item.snapshot.Status)) continue;
        const state = await mission(item.snapshot.MissionID).load();
        if (state.Status === 'SUCCESS') {
          await saveCheckpoint(state);
          continue;
        }
        if (!['RUNNING', 'PAUSING', 'RESUMING'].includes(state.Status)) continue;
        if (!state.Control?.PauseRequest && state.Tasks.length > 0 && state.Tasks.every((task) => task.Status === 'SUCCESS')) {
          try {
            if (!await recoveryOutput(store)) throw new Error('RECOVERY_REQUIRED: corrupt execution journal');
            await requireSettledBudget(state.MissionID);
            const history = await supervisorExecutions(store.directory()).replay();
            const prior = [...history].reverse().find((entry) => entry.Phase === 'FINAL_REVIEW' &&
              entry.MissionID === state.MissionID);
            let status;
            const latestTask = state.Tasks.at(-1);
            if (latestTask?.FollowUpOfTaskID) status = 'SUCCESS';
            else if (prior) {
              if (prior.Status !== 'SUCCESS' || typeof prior.Review?.accepted !== 'boolean' ||
                  prior.ReviewBindingSHA256 !== finalReviewBinding(state, prior.Review)) {
                throw new Error('RECOVERY_REQUIRED: final review does not bind to the recovered attempts');
              }
              status = prior.Review.accepted ? 'SUCCESS' : 'FAILED';
            }
            else if (!adapter && !config.supervisor.enabled) status = 'SUCCESS';
            else throw new Error('Final supervisor review requires an authorized continuation');
            const evidenceState = latestTask?.FollowUpOfTaskID ? { ...state, Tasks: [latestTask] } : state;
            const findings = status === 'SUCCESS' ? await acceptedEvidenceFindings(evidenceState) : [];
            if (findings.length) status = 'FAILED';
            await store.setStatus(status); await saveCheckpoint(await store.load());
            await checkpoint(state.ProjectID, state.MissionID).saveReport({ ProjectID: state.ProjectID,
              MissionID: state.MissionID, Status: status, RecoveredAt: new Date().toISOString(),
              ...(findings.length ? { FailureReason: 'STALE_OR_CONFLICTING_EVIDENCE', EvidenceFindings: findings } : {}),
              CompletedTasks: state.Tasks.map((task) => task.TaskID), InterruptedTasks: [], Worktrees: [] });
          } catch (error) {
            const current = await store.load();
            if (current.Status === 'SUCCESS') throw error;
            await store.setStatus('RECOVERY_REQUIRED'); await saveCheckpoint(await store.load());
            await checkpoint(state.ProjectID, state.MissionID).saveReport({ ProjectID: state.ProjectID,
              MissionID: state.MissionID, Status: 'RECOVERY_REQUIRED', FailureReason: error.message,
              RecoveredAt: new Date().toISOString() });
          }
          continue;
        }
        await store.markInterrupted(await confirmStoppedWorkers(state));
        const interrupted = await mission(state.MissionID).load();
        await saveCheckpoint(interrupted);
        const saved = await checkpoint(state.ProjectID, state.MissionID).load();
        const events = await recoveryOutput(store);
        for (const task of events ? interrupted.Tasks.filter((entry) => entry.Status === 'INTERRUPTED') : []) {
          await checkpoint(state.ProjectID, state.MissionID).resumeContext(task, saved.snapshot, events);
        }
        await checkpoint(state.ProjectID, state.MissionID).saveReport({ ProjectID: state.ProjectID,
          MissionID: state.MissionID, Status: 'RECOVERY_REQUIRED', RecoveredAt: new Date().toISOString(),
          CompletedTasks: interrupted.Tasks.filter((task) => task.Status === 'SUCCESS').map((task) => task.TaskID),
          InterruptedTasks: interrupted.Tasks.filter((task) => task.Status === 'INTERRUPTED').map((task) => task.TaskID),
          Worktrees: saved.snapshot.Git ?? [],
          ...(events ? {} : { FailureReason: 'CORRUPT_EXECUTION_JOURNAL' }) });
      } finally { await release(); }
    }
    await restoreQueue();
    return recovery();
  };
  let recoveryInFlight = null;
  const recoverSessions = () => {
    recoveryInFlight ??= recoverSessionState().finally(() => { recoveryInFlight = null; });
    return recoveryInFlight;
  };
  const runMission = async (item, { workers, signal: schedulerSignal }) => {
    const limits = budget ? await budget.limits(item.missionID) : null;
    const deadline = timeLimitSignal(missionDeadline(limits?.Binding));
    const store = mission(item.missionID);
    const initial=await store.load();
    const resource=resourceTimeSignal(initial.ResourceLimits);
    const signal=AbortSignal.any([schedulerSignal,deadline,resource].filter(Boolean));
    const stopForResources=async reason=>{
      await queueJournal.removed(item.missionID,reason);
      const state=await store.pause(reason,true);
      await saveCheckpoint(state);
      if (state.PromptID) await promptHistory(path('projectData'),state.ProjectID).append({
        PromptID:state.PromptID,Status:state.Status,ResultSummary:reason});
      return {Status:state.Status,MissionID:item.missionID,Reason:reason};
    };
    const release = await missionLock(store.directory()).acquire();
    let checkpointTimer; let unsubscribeOutput;
    try {
    if (initial.Status==='PARTIAL') return {Status:'PARTIAL',MissionID:item.missionID,Reason:initial.FailureReason};
    if (initial.Status === 'SUCCESS') return { Status: 'SUCCESS', MissionID: item.missionID, Reused: true };
    for (const task of initial.Tasks) {
      if (task.Status!=='SUCCESS') acceptancePlan(task.Acceptance,{contract:Boolean(commitmentsEnabled)});
    }
    await requireReconciledGit(store, true);
    if (resource?.aborted) return await stopForResources(resource.reason.message);
    if (item.controlResumeID && await unsettledDispatch(item.missionID)) {
      await store.setStatus('RECOVERY_REQUIRED');
      return { Status: 'RECOVERY_REQUIRED', MissionID: item.missionID };
    }
    if (!await store.beginControlRun(item.controlResumeID)) {
      const current = await store.load();
      if (current.Status === 'PLANNED' && current.Control?.PauseRequest) {
        await saveCheckpoint(await store.closeWorkerBoundary());
        await queueJournal.removed(item.missionID, 'CONTROLLED_PAUSE');
        return { Status: 'PAUSED', MissionID: item.missionID };
      }
      return { Status: current.Status, MissionID: item.missionID };
    }
    if (!item.controlResumeID) await store.recover({ taskID: item.taskID });
    await store.setStatus('RUNNING');
    await saveCheckpoint(await store.load());
    await queueJournal.started(item.missionID);
    unsubscribeOutput = missionOutputStore(join(store.directory(), 'output.jsonl')).subscribe((event) => {
      if (['TOOL_STARTED', 'TOOL_COMPLETED', 'FILE_CHANGED', 'TEST_COMPLETED', 'ERROR', 'FINAL_RESPONSE'].includes(event.EventType)) {
        store.load().then(saveCheckpoint).catch((error) =>
          onEvent({ Type: 'CHECKPOINT_FAILED', MissionID: item.missionID, Error: error.message }));
      }
    });
    checkpointTimer = setInterval(() => { store.load().then(saveCheckpoint).catch((error) =>
      onEvent({ Type: 'CHECKPOINT_FAILED', MissionID: item.missionID, Error: error.message })); }, 5000);
    checkpointTimer.unref();
    const candidate = candidateFor(item.project);
    if (candidate) {
      if (item.resume && (await council.result(grant.CouncilID)).Status !== 'ACCEPTED')
        throw new Error('Candidate continuation requires the owner Council decision');
      await candidate.check(item.missionID);
    }
    async function requireCouncilDecision(state) {
      const prior = await council.result(grant.CouncilID);
      let review = prior.Status === 'PREPARED' ?
        await council.start(grant.CouncilID,{signal,evidence:state.PlanRecovery ? {Stage:'PLAN_REVIEW_BEFORE_WORKERS',PlanSHA256:state.PlanRecovery.PlanSHA256,Wish:state.Wish,Tasks:state.Tasks.map(({TaskID,Title,Description,AssignedProfileID,Dependencies,Acceptance})=>({TaskID,Title,Description,AssignedProfileID,Dependencies,Acceptance}))} : {Wish:state.Wish,Tasks:state.Tasks.map(task=>({
          TaskID:task.TaskID,Title:task.Title,Dependencies:task.Dependencies,Summary:task.Summary,
          Evidence:task.VerifiedEvidence,Tests:task.EvidenceManifest?.Commands
        }))}}) : prior;
      resource?.throwIfAborted();
      if (state.PlanRecovery && (review.ReviewPlanSHA256!==state.PlanRecovery.PlanSHA256 || review.Records?.length!==7 ||
          review.Records.some(row=>row.Provenance!=='REAL' || row.FailureReason || row.EffectiveModel!=='deepseek-v4-pro'))) {
        const reason='Council evidence does not confirm seven real responses for the published plan';
        await store.setStatus('FAILED',{reason});
        return {Status:'FAILED',MissionID:item.missionID,Reason:reason};
      }
      if (!['ACCEPTED','OWNER_PENDING','REJECTED','DEFERRED'].includes(review.Status) || review.Rehearsal || review.MissingOpinions || review.MissingCritiques) {
        await store.setStatus('FAILED');
        return {Status:'FAILED', MissionID:item.missionID, Reason:'S01 Council did not complete all real calls'};
      }
      const journal = missionOutputStore(join(store.directory(), 'output.jsonl'));
      const councilEvent = (EventType, Payload) => journal.append({ MissionID:item.missionID,
        AgentID:'COUNCIL', EventType, Payload, Provenance:'controller' });
      if (review.Status === 'OWNER_PENDING') {
        await councilEvent('COUNCIL_OWNER_PENDING',{CouncilID:grant.CouncilID});
        await saveCheckpoint(await store.load());
        try {
          do {
            await delay(450,undefined,{signal});
            review = await council.result(grant.CouncilID);
          } while (review.Status === 'OWNER_PENDING');
        } catch (error) {
          if (!signal.aborted || resource?.aborted) throw error;
          await store.pause(signal.reason?.message ?? 'OWNER_PAUSE');
          return {Status:'PAUSED', MissionID:item.missionID};
        }
      }
      await councilEvent('COUNCIL_OWNER_DECIDED',{CouncilID:grant.CouncilID, Decision:review.Status,
        DecisionSHA256: createHash('sha256').update(review.Decision).digest('hex'),
        ReviewPlanSHA256: review.ReviewPlanSHA256 ?? null});
      if (review.Status !== 'ACCEPTED') {
        await store.setStatus('FAILED',{reason:'Council decision: '+review.Status});
        return {Status:'FAILED', MissionID:item.missionID, Reason:'Council decision: '+review.Status};
      }
      signal.throwIfAborted();
      await store.setStatus('RUNNING');
    }
    if (recoveredS01(grant?.MissionID) && candidate) {
      const {loadWalkthrough}=await import('./s01-walkthrough.js');
      const approved=await recoverS01Plan(path('missions'),await loadWalkthrough());
      if (!matchesPublishedPlan(initial,approved,grant)) throw Error('Recovered plan binding mismatch');
      const stopped=await requireCouncilDecision(initial);
      if (stopped) return stopped;
    }
    const trees = missionWorktrees(item.project.GitRepository, join(path('worktrees'), item.project.ProjectID));
    const acceptance = commitmentsEnabled ? commitmentAcceptance({
      contracts: (task) => task.Commitment ?? null,
      reviewer: commitmentsEnabled.reviewer,
      headOf: worktreeHead,
      fingerprintOf: worktreeState,
      inside: insideWorktree,
      testsFor: async ({ task, meta }) => {
        const nonce = meta?.evidenceNonce ?? null;
        const events = await readExecutionJournal(join(store.directory(), 'output.jsonl'), { strict: true });
        return { ...trustedTestResults(events, { MissionID: item.missionID, TaskID: task.TaskID,
          ExecutionID: task.ExecutionID, Attempt: task.Attempt, Nonce: nonce,
          Commands: acceptancePlan(task.Acceptance,{contract:true}).commands }),
        Snapshot: latestSnapshot(events, { MissionID: item.missionID, TaskID: task.TaskID,
          ExecutionID: task.ExecutionID, Nonce: nonce }) };
      },
      denials: (denial) => appendDenial(store.directory(), denial)
    }) : null;
    const execute = async (task, profile, context) => {
      requireWorkerIsolation();
      const treePath = join(path('worktrees'),item.project.ProjectID,item.missionID,task.TaskID);
      await candidate?.check(item.missionID);
      await candidate?.tree(item.missionID,task.TaskID,task.GitWorktree ?? treePath,Boolean(task.GitWorktree));
      const sourceBase = candidate ? await candidate.dependencyBase(await store.load(), task) : item.project.DefaultBranch;
      const tree = task.GitWorktree ? { path: task.GitWorktree, branch: task.GitBranch, reused: true } :
        await trees.ensure(item.missionID, task.TaskID, sourceBase, store.directory());
      await candidate?.tree(item.missionID,task.TaskID,tree.path,true);
      await context.update({ GitBranch: tree.branch, GitWorktree: tree.path, CurrentStep: 'agent execution' });
      context.signal.throwIfAborted();
      const revision = tree.BaseCommit ?? await worktreeHead(tree.path);
      if (candidate && revision !== sourceBase) throw new Error('Candidate worker worktree base changed');
      accounting.reserve(profile.ProfileID);
      const recipient = task.RecipientAgentID ?? 'WORKER-' + context.workerID;
      const runner = budget ? await accounting.reserveWorker({ ExecutionID: context.executionID,
        ProjectID: item.project.ProjectID, MissionID: item.missionID, TaskID: task.TaskID,
        AttemptID: `worker:${context.executionID}`, IdempotencyKey: `worker:${context.executionID}`,
        ExecutionRole: 'WORKER', AgentID: recipient, profile }) : null;
      const workerDeadline = timeLimitSignal(runner?.DeadlineAt ? Date.parse(runner.DeadlineAt) : Infinity);
      const workerSignal = workerDeadline ? AbortSignal.any([context.signal, workerDeadline]) : context.signal;
      const journalDispatch = Boolean(commitmentsEnabled || !executor || budget);
      let dispatched = false;
      let operation = null;
      let closeAgentControl;
      try {
        workerSignal.throwIfAborted();
        const commitment = admission?.({ ...task, missionID: item.missionID,
          projectID: item.project.ProjectID, attempt: (task.Attempt ?? 0) + 1 }, tree, revision, candidate ? runner : null);
        if (commitment) await context.update({ Commitment: commitment });
        const WorkerContext = await workerContext({ projectID: item.project.ProjectID, missionID: item.missionID,
          executionID: context.executionID, task, tree, revision, commitment,
          retrieve: input => retrieveProjectMemory(item.project, { ...input, strictPaths: true }) });
        const scopedTask = { ...task, ...(commitment ? { Commitment: commitment } : {}), GitBranch: tree.branch, GitWorktree: tree.path };
        const logicalWorkerID = task.RecipientAgentID ? Number(task.RecipientAgentID.slice(7)) : context.workerID;
        const inbox = agentInbox(store.directory(), recipient);
        const legacyMessages = (await inbox.pending()).filter((message) => message.TaskID === task.TaskID ||
          (task.FollowUpMessageIDs ? task.FollowUpMessageIDs.includes(message.MessageID) : message.TaskID === task.FollowUpOfTaskID));
        workerSignal.throwIfAborted();
        operation = { OperationID: `worker:${context.executionID}`, MissionID: item.missionID,
          TaskID: task.TaskID, Attempt: (task.Attempt ?? 0) + 1, ExecutionID: context.executionID,
          OperationType: 'PROVIDER_DISPATCH',
          BudgetReservationID: runner?.BudgetReservationID ?? runner?.ReservationID ?? null,
          IdempotencyKey: `worker:${context.executionID}` };
        const signalInbox = signals(store);
        const { pending: pendingSignals, prepared: WorkerPrompt } = await signalInbox.dispatch(task.TaskID, context.executionID,
          (signals) => workerPrompt(scopedTask, { WorkerContext, ownerMessages: [...legacyMessages, ...signals],
            agentControlEnabled: Boolean(authority && profile.Runtime === 'CodexCLI') }));
        const ownerMessages = [...legacyMessages, ...pendingSignals];
        const delivered = new Map();
        workerSignal.throwIfAborted();
        if (journalDispatch) await recordOperation(store.directory(), { ...operation, State: 'STARTED',
          StartedAt: new Date().toISOString() });
        await runner?.sent();
        if (budget) budget.dispatch.authorize(runner, { Provider: runner?.Provider, Model: runner?.RequestedModel,
          MissionID: runner?.MissionID, ExecutionID: runner?.ExecutionID, AttemptID: runner?.AttemptID,
          BillingClass: runner?.BillingClass });
        workerSignal.throwIfAborted();
        let agentControl;
        if (authority) {
          const binding = { projectID: item.project.ProjectID, missionID: item.missionID };
          const grant = authority.issue({ ...binding, identity: recipient.toUpperCase(), taskID: task.TaskID,
            executionID: context.executionID, attempt: operation.Attempt, workerSlot: task.WorkerID, signal: workerSignal });
          const client = workerControllerClient(workerAddress, grant.token);
          closeAgentControl = () => { grant.revoke(); client.close(); };
          agentControl = Object.freeze({
            request: (method, params) => client.request(method, { ...params, ...binding, policyVersion: workerControlPolicyVersion }),
            environment: Object.freeze({
              JINKA_WORKER_CONTROLLER_ADDRESS: workerAddress, JINKA_WORKER_CONTROLLER_TOKEN: grant.token,
              JINKA_WORKER_CONTROLLER_PROJECT: binding.projectID, JINKA_WORKER_CONTROLLER_MISSION: binding.missionID,
              JINKA_WORKER_CONTROLLER_POLICY: String(workerControlPolicyVersion)
            })
          });
        }
        dispatched = true;
        const result = await actualExecutor(scopedTask, profile,
          { ...context, update: context.observe, WorkerContext, WorkerPrompt, signal: workerSignal, agentID: recipient,
            ProjectID: item.project.ProjectID, MissionID: item.missionID,
            logicalWorkerID, journalPath: join(store.directory(), 'output.jsonl'),
            agentControl, ownerMessages, markDelivered: async (message) => {
              const signal = pendingSignals.find((entry) => entry.MessageID === message.MessageID);
              if (signal) {
                const record = await signalInbox.transition(signal.MessageID, 'DELIVERED');
                delivered.set(record.MessageID, record);
                await signalEvent(store, record, context.executionID, 'MISSION_SIGNAL_DELIVERED');
                return;
              }
              await inbox.transition(message.MessageID, 'DELIVERED');
              await missionOutputStore(join(store.directory(), 'output.jsonl')).append({ MissionID: item.missionID,
                TaskID: task.TaskID, WorkerID: logicalWorkerID, ExecutionID: context.executionID,
                Provider: 'owner', RequestedModel: null, RuntimeModel: null, ProfileID: null,
                EventType: 'OWNER_MESSAGE_DELIVERED', Payload: { AgentID: recipient,
                  MessageID: message.MessageID }, Provenance: 'owner' });
            } });
        closeAgentControl?.();
        if (workerSignal.aborted) workerSignal.throwIfAborted();
        for (const [messageID, record] of delivered) {
          if (!Array.isArray(result.acknowledgedSignals) || !result.acknowledgedSignals.includes(messageID)) continue;
          await signalInbox.transition(messageID, 'ACKNOWLEDGED', { Acknowledgement: {
            AgentID: recipient, ExecutionID: context.executionID, At: new Date().toISOString() } });
          await signalEvent(store, record, context.executionID, 'MISSION_SIGNAL_ACKNOWLEDGED');
        }
        accounting.record(result.tokenUsage);
        await runner?.settle(profile.Runtime === 'CodexCLI' ? result.tokenUsage : null);
        if (journalDispatch) await recordOperation(store.directory(), { ...operation, State: 'SUCCEEDED',
          FinishedAt: new Date().toISOString() });
        if (task.ExcludedPaths?.length && !await verifyTaskScope(scopedTask, revision).catch(() => false)) {
          return { ...result, code: 1, reason: 'TASK_SCOPE_VIOLATION' };
        }
        return result;
      } catch (error) {
        const reason = error?.category ?? workerSignal.reason?.code ?? 'WORKER_EXECUTION_FAILED';
        if (journalDispatch) await recordOperation(store.directory(), { ...(operation ?? { OperationID: `worker:${context.executionID}`,
          MissionID: item.missionID, TaskID: task.TaskID, ExecutionID: context.executionID,
          OperationType: 'PROVIDER_DISPATCH' }), State: dispatched ? 'UNCERTAIN' : 'FAILED',
          Reason: reason, FinishedAt: new Date().toISOString() }).catch(() => {});
        if (dispatched) await runner?.unknown(reason).catch(() => {});
        else await runner?.failed('NOT_DISPATCHED').catch(() => {});
        accounting.record(null); throw error;
      } finally { closeAgentControl?.(); }
    };
    const state = await missionWorkers(store, config, { execute, capacity,
      review: async (task, result) => {
        signal.throwIfAborted();
        return item.resume && !candidate ? true : accepted(task, result, { directory: store.directory(), missionID: item.missionID });
      }, size: workers,
      timeoutMs: initial.ResourceLimits?.TaskTimeoutMs ?? config.mission.taskTimeoutMs,
      deadlineFor: task => workerExecutionDeadline(initial, task, !executor &&
        config.profiles.some(profile=>profile.ProfileID===task.AssignedProfileID && ['CodexCLI','DirectAPI'].includes(profile.Runtime))),
      processes, acceptance,
      afterTask:initial.Estimation ? ()=>store.recordEstimation('WORKER_COMPLETED') : null, heartbeatMs: commitmentsEnabled ? 2000 : 0, onEvent: (event) => { onEvent(event);
        if (commitmentsEnabled && ['WORKER_STARTED', 'WORKER_HEARTBEAT', 'WORKER_FINISHED'].includes(event.Type)) {
          missionOutputStore(join(store.directory(), 'output.jsonl')).append({ MissionID: item.missionID,
            TaskID: event.TaskID ?? null, WorkerID: event.WorkerID ?? null, ExecutionID: event.ExecutionID ?? null,
            EventType: event.Type, Payload: { At: event.At ?? new Date().toISOString(),
              ...(event.Type==='WORKER_STARTED' ? {WorkerMaxWallTimeMs:event.WorkerMaxWallTimeMs,
                EstimatedDurationSeconds:event.EstimatedDurationSeconds} : {}) },
            Provenance: 'controller' }).catch(() => {});
        }
        store.load().then(saveCheckpoint).catch(() => {}); } }).run(signal);
    if (budget && !executor && !reviewer) await (async () => {
      const completedWorkers = await store.load();
      const admitted=budget.usage(item.missionID).Calls;
      for (const task of completedWorkers.Tasks) {
        const profile=config.profiles.find(row=>row.ProfileID===task.AssignedProfileID);
        const calls=admitted.filter(row=>row.ExecutionID===task.ExecutionID && row.State==='SETTLED' &&
          row.EffectiveModel===profile?.ModelID && ['SUBSCRIPTION_ROUTE','METERED_API_ROUTE'].includes(row.Route));
        if (!profile || !calls.length) continue;
        const passed=task.Status==='SUCCESS' && task.VerifiedEvidence?.SHA256 &&
          !(await acceptedEvidenceFindings({...completedWorkers,Tasks:[task]})).length;
        const failure=task.Status==='FAILED' && task.AcceptanceGate?.Reason==='EVIDENCE_NOT_VERIFIED' &&
          task.AcceptanceGate.Verification?.Findings?.some(finding=>finding.Code==='NEGATIVE_TEST');
        if (!passed && !failure) continue;
        await reputation.record(profile,{MissionID:item.missionID,TaskID:task.TaskID,AttemptID:task.ExecutionID,
          Attempt:task.Attempt,Outcome:passed?'PASS':'FAIL',Verified:true,Kind:task.Kind,
          Difficulty:task.RequiredTier===profile.Tier ? profile.Tier : 'UNKNOWN',
          Evidence:[passed?task.VerifiedEvidence.SHA256:'output.jsonl#'+task.ExecutionID,...calls.map(call=>call.ReservationID ?? call.RequestID)]});
      }
    })().catch(error=>onEvent({Type:'MODEL_REPUTATION_WRITE_FAILED',MissionID:item.missionID,Error:error.message}));
    if (state.Tasks.some((task) => task.ProcessOutcome?.RecoveryRequired || task.GitRecoveryRequired)) {
      await store.setStatus('RECOVERY_REQUIRED'); await saveCheckpoint(await store.load());
      return { Status: 'RECOVERY_REQUIRED', MissionID: item.missionID };
    }
    if (resource?.aborted) return await stopForResources(resource.reason.message);
    if (signal.aborted) { await store.pause(signal.reason?.message ?? 'OWNER_PAUSE');
      await saveCheckpoint(await store.load()); return { Status: 'PAUSED', MissionID: item.missionID }; }
    if (state.Tasks.some((task) => ['PAUSED', 'INTERRUPTED'].includes(task.Status))) {
      await store.setStatus('PAUSED'); await saveCheckpoint(await store.load());
      return { Status: 'PAUSED', MissionID: item.missionID };
    }
    const ready=state.Tasks.filter(task=>task.Kind!=='integration' && task.Status==='PLANNED' &&
      task.Dependencies.every(id=>state.Tasks.find(other=>other.TaskID===id)?.Status==='SUCCESS'));
    if (ready.length) {
      const blocked=runningResourceBlock(state) ?? (ready.every(task=>retryExhausted(state,task))?'RETRY_LIMIT_REACHED':null);
      if (blocked) return await stopForResources(blocked);
    }
    const atBoundary = await store.closeWorkerBoundary();
    if (atBoundary.Status === 'PAUSED') return { Status: 'PAUSED', MissionID: item.missionID };
    if (candidate) {
      const workers = state.Tasks.filter(task=>task.Kind!=='integration');
      if (workers.length<4 || workers.some(task=>task.Status!=='SUCCESS')) {
        await store.setStatus('FAILED');
        return {Status:'FAILED', MissionID:item.missionID, Reason:'S01 requires four successful Workers'};
      }
      if (!state.PlanRecovery) {
        const stopped=await requireCouncilDecision(state);
        if (stopped) return stopped;
      }
    }
    for (const task of state.Tasks.filter((entry) => entry.Kind === 'integration' && entry.Status === 'PLANNED')) {
      if (!candidate && (item.resume || item.project.IntegrationPolicy !== 'verified-auto' || !config.mission.autoMerge)) {
        await store.setStatus('STUCK');
        return { Status: 'AWAITING_MANUAL_MERGE', MissionID: item.missionID };
      }
      await missionIntegration(store, item.project.GitRepository, join(path('worktrees'), item.project.ProjectID),
        { baseRef: item.project.DefaultBranch, advanceBase: Boolean(candidate) || config.mission.autoMerge, candidate,
          contain: Boolean(deadline || resource), processContainment: config.agent.processContainment }).run(task.TaskID, signal);
    }
    const finished = await store.load();
    if (item.followUp) {
      const findings = await acceptedEvidenceFindings({ ...finished,
        Tasks: finished.Tasks.filter((task) => task.TaskID === item.taskID) });
      const status = !findings.length && finished.Tasks.every((task) => task.Status === 'SUCCESS') ? 'SUCCESS' : 'FAILED';
      await store.setStatus(status); await saveCheckpoint(await store.load());
      return { Status: status, MissionID: item.missionID, Tasks: finished.Tasks.length };
    }
    let auditFailure = null;
    if (finished.PromptID) {
      const prompt = await promptHistory(path('projectData'), item.project.ProjectID).show(finished.PromptID);
      if (prompt?.TemplateID === 'EN_PROJECT_AUDIT' && finished.Tasks.every((task) => task.Status === 'SUCCESS')) {
        const output = finished.Tasks.find((task) => task.Kind === 'coding' && task.GitWorktree);
        try {
          if (!output) throw new Error('Audit worktree is missing');
          await contexts.importAudit(item.project, output.GitWorktree);
        } catch (error) { auditFailure = `AUDIT_IMPORT_FAILED: ${error.message}`; }
      }
    }
    const projectMemory = await retrieveProjectMemory(item.project, { query: finished.Wish, paths: [] });
    const decision = await supervisor.accept(finished, { projectRoot: item.project.RootDirectory, store, signal, projectMemory });
    const productVerified = !candidate || finished.Tasks.some(task=>task.Kind==='integration' &&
      task.Status==='SUCCESS' && task.BaseAdvanced && task.ProductOutcome?.Status==='WORKING_SOFTWARE' &&
      task.ProductOutcome.Commit===task.BaseCommit);
    const status = decision.accepted && productVerified && !auditFailure && finished.Tasks.every((task) => task.Status === 'SUCCESS') ?
      'SUCCESS' : 'FAILED';
    await store.setStatus(status,{reason:status==='FAILED' ? auditFailure ?? decision.reason ?? 'ACCEPTANCE_NOT_VERIFIED' : null});
    if (finished.PromptID) await promptHistory(path('projectData'), item.project.ProjectID).append({
      PromptID: finished.PromptID, Status: status, ResultSummary: auditFailure ?? decision.reason ?? status });
    return { Status: status, MissionID: item.missionID, Tasks: finished.Tasks.length };
    } catch (error) {
      if (error.gitRecoveryRequired || error.processOutcome?.RecoveryRequired) {
        await store.setStatus('RECOVERY_REQUIRED');
        return { Status: 'RECOVERY_REQUIRED', MissionID: item.missionID };
      }
      if (resource?.aborted) return await stopForResources(resource.reason.message);
      if (signal.aborted) { await store.pause(signal.reason?.message ?? 'OWNER_PAUSE');
        await saveCheckpoint(await store.load()); return { Status: 'PAUSED', MissionID: item.missionID }; }
      if (limits?.Binding && /^BUDGET_/.test(error.message)) {
        const state = await store.setStatus('FAILED');
        if (state.PromptID) await promptHistory(path('projectData'), item.project.ProjectID).append({
          PromptID: state.PromptID, Status: 'FAILED', ResultSummary: error.message });
        return { Status: 'FAILED', MissionID: item.missionID, Reason: error.message };
      }
      throw error;
    } finally { clearInterval(checkpointTimer); unsubscribeOutput?.();
      try {
        const completed=await store.load();
        await saveCheckpoint(completed.ResourceLimits && ['SUCCESS','FAILED','PARTIAL'].includes(completed.Status) ?
          await store.recordResourceOutcome() : completed);
      } catch (error) {
        onEvent({Type:'CHECKPOINT_FAILED',MissionID:item.missionID,Error:error.message});
      } finally { await release(); }
    }
  };
  const capacity = workerCapacity(config);
  const scheduler = missionScheduler(config, runMission, capacity);
  const councilAdapter = councilInvokeFactory && budget ? councilInvokeFactory(accounting.admission) : councilInvoke;
  const admittedCouncil = councilAdapter ?? (budget ? councilApiInvoke({
    ...(grant?.MissionID === s01SeventhMissionID ? { synthesisTimeoutMs: 150000, panelOutputTokens: 4096 } : {}),
    dispatch: accounting.dispatch,
    maxOutputTokens: budgetPolicy.maxOutputTokensPerRequest ?? undefined,
    beforeRequest: (request) => accounting.reserveDirectRequest({ ...request, ExecutionRole: 'COUNCIL' }) }) : null);
  const council = missionCouncil(resolve(dirname(configPath), config.council.artifacts), config.profiles,
    { invoke: admittedCouncil, enabled: config.council.enabled, admitted: Boolean(budget),
      unlimitedModel: profile => ownerUnlimitedModel(budgetPolicy,profile) });
  const candidatePreflight = async project => {
    const candidate = candidateFor(project);
    if (!candidate || !commitmentsEnabled || !budget) throw new Error('S01 candidate requires a scoped grant and verification commitments');
    await candidate.check(grant.MissionID);
    await candidate.checkCommitIdentity();
    if ((grant.MissionID===s01ThirdMissionID || recoveredS01(grant.MissionID))) {
      const {loadWalkthrough}=await import('./s01-walkthrough.js');
      const story=await loadWalkthrough();
      const review=await council.preflight(grant.CouncilID);
      const recovered=recoveredS01(grant.MissionID);
      if (recovered) {
        const plan=await recoverS01Plan(path('missions'),story);
        if (plan.PlanSHA256!==grant.RecoveredPlanSHA256) throw Error('S01 recovered plan differs from authorization');
      }
      const attempt=grant.MissionID===s01SeventhMissionID?'seventh':grant.MissionID===s01SixthMissionID?'sixth':grant.MissionID===s01FifthMissionID?'fifth':recovered?'fourth':'third';
      const decision=await readFile(resolve(dirname(configPath),'../checkpoints/before-s01-live-'+attempt+'-attempt/owner-authorization.json'));
      if (createHash('sha256').update(decision).digest('hex')!==grant.OwnerDecisionSHA256 ||
          s01ExecutionPlanDigest(config,story,grant,review.Participants)!==grant.ExecutionPlanSHA256)
        throw Error('S01 owner decision or execution envelope differs from its grant');
    }
    if (recoveredS01(grant.MissionID) || s01PlanningAttempts(grant.MissionID)>1) await candidate.available(mission(grant.MissionID).directory());
    return {MissionID:grant.MissionID, ...(grant.RecoveredPlanSHA256 ? {RecoveredPlanSHA256:grant.RecoveredPlanSHA256} : {}), CandidateBranch:candidate.Branch, IntegrationPolicy:project.IntegrationPolicy};
  };
  const councilGate = async project => {
    if (!config.council.enabled || !grant?.CouncilID) throw new Error('S01 Council requires a DirectAPI route and question-bound approval');
    const review = await council.preflight(grant.CouncilID);
    if (review.MissionID !== grant.MissionID || review.ProjectID !== project.ProjectID) throw new Error('S01 Council approval scope mismatch');
    const profiles = review.Participants.map(member=>config.profiles.find(profile=>profile.ProfileID===member.ProfileID));
    const usage = budget?.usage(grant.MissionID).BudgetPolicy;
    const route = await budget?.routePreflight(grant.MissionID,profiles,0);
    const capped = profiles.some(profile => !ownerUnlimitedModel(budgetPolicy,profile));
    if (!route?.Allowed || profiles.some(profile=>profile?.Runtime!=='DirectAPI') ||
        capped && (route.RemainingRequests < review.Calls ||
          !usage?.InternalMonetaryEnforcement || !route.LimitUSD || Number(route.LimitUSD) > 20))
      throw new Error('S01 Council requires a priced DirectAPI route, sufficient call quota and INTERNAL budget at most USD 20');
    return {CouncilID:grant.CouncilID, Models:profiles.map(profile=>profile.Provider+'/'+profile.ModelID), Calls:review.Calls,
      OwnerUnlimitedModels:[...new Set(route.OwnerUnlimitedModels)]};
  };
  const schedule = async (record, project, workers) => {
    const state = await mission(record.MissionID).load();
    if (state.Status==='PARTIAL') return {completion:Promise.resolve({Status:state.Status,MissionID:state.MissionID,
      Reason:state.FailureReason})};
    if (state.Estimation) {
      await mission(record.MissionID).recordEstimation('SCHEDULER_ADMISSION');
      await saveCheckpoint(await mission(record.MissionID).load());
    }
    workers=Math.min(workers ?? state.ResourceLimits?.MaxConcurrentWorkers ?? config.multiMission.MissionMaxWorkers,
      state.ResourceLimits?.MaxConcurrentWorkers ?? Infinity);
    if (!record.journaled) await queueJournal.enqueued({ MissionID: record.MissionID, ProjectID: project?.ProjectID ?? null, Workers: workers,
      TaskID: record.taskID ?? null, Resume: record.resume === true, FollowUp: record.followUp === true });
    const completion = scheduler.submit(record.MissionID, project, workers,
      { taskID: record.taskID, resume: record.resume, followUp: record.followUp,
        priority:state.Control?.Priority,controlResumeID:record.controlResumeID,
        ...(state.ResourceLimits ? {deadline:Date.parse(state.ResourceLimits.DeadlineAt),onQueueTimeout:async ()=>{
          const store=mission(record.MissionID);
          const stopped=await store.pause('TIME_LIMIT_REACHED',true);
          await queueJournal.removed(record.MissionID,'TIME_LIMIT_REACHED');
          await saveCheckpoint(await store.recordResourceOutcome());
          return {Status:stopped.Status,MissionID:stopped.MissionID,Reason:'TIME_LIMIT_REACHED'};
        }} : {}) });
    completion.catch(() => {});
    return { completion };
  };
  const scheduleRetry = async (id, taskID, profileID = null) => {
    if (scheduler.status().ActiveMissions.includes(id) || scheduler.status().QueuedMissions.includes(id)) {
      throw new Error(`Mission already active: ${id}`);
    }
    requireWorkerIsolation();
    await requireSettledBudget(id);
    await requireReconciledGit(mission(id));
    if (scheduler.status().ActiveMissions.includes(id) || scheduler.status().QueuedMissions.includes(id)) throw new Error(`Mission is active: ${id}`);
    const store = mission(id);
    const state = await store.load();
    const task = state.Tasks.find((entry) => entry.TaskID === taskID);
    if (!task || task.Status !== 'FAILED') throw new Error(`Task is not failed: ${taskID}`);
    if (task.Attempt >= config.mission.maxAttempts) throw new Error(`Task attempt limit reached: ${taskID}`);
    if (profileID) {
      selectJinkaProfile(config, { profileID });
      await store.patch(taskID, { AssignedProfileID: profileID });
    }
    await store.transition(taskID, 'PLANNED', { FailureReason: null, WorkerID: null, ExecutionID: null });
    for (const dependent of state.Tasks.filter((entry) => entry.Status === 'BLOCKED' && entry.FailureReason === 'DEPENDENCY_FAILED')) {
      await store.transition(dependent.TaskID, 'PLANNED', { FailureReason: null });
    }
    await store.setStatus('PLANNED');
    return schedule({ MissionID: id }, projects.get(state.ProjectID));
  };
  const completingReview = (state, taskID) => !taskID && state.Status === 'RECOVERY_REQUIRED' &&
    state.Tasks.length > 0 && state.Tasks.every((task) => task.Status === 'SUCCESS');
  const registeredProject = (projectID, enabled = false) => {
    requireProjectID(projectID);
    const project = projects.get(projectID);
    if (!project || enabled && !project.Enabled) {
      throw new Error(enabled ? `Project unavailable: ${projectID}` : `Unknown project: ${projectID}`);
    }
    return project;
  };
  const backlog = engineeringBacklog(path('projectData'), {
    project: registeredProject, mission: id => mission(id).load()
  });
  return Object.freeze({
    projects,
    scheduler,
    backlog,
    council: { ...council, prepare: async (question, participants, scope = {}) => {
      if (scope.missionID != null) {
        registeredProject(scope.projectID, true);
        const state = await mission(scope.missionID).load();
        if (state.ProjectID !== scope.projectID) throw new Error('COUNCIL_MISSION_PROJECT_MISMATCH');
        if (!budget) throw new Error('BUDGET_LEDGER_NOT_CONFIGURED');
      }
      return council.prepare(question, participants, scope);
    } },
    get councilParticipants() { return config.council.participants; },
    aiTeam,
    launchPreflight: async projectID => {
      const project = registeredProject(projectID,true);
      const profileID = config.supervisor.profileID;
      const team = await aiTeam();
      const primary = team.primary;
      const ready = primary?.ProfileID === profileID && primary.Eligible === true && primary.RoleEligibility?.includes('SUPERVISOR') === true;
      const target = project.IntegrationPolicy === 'ONE_TIME_CANDIDATE' && grant?.ProjectID === projectID ?
        grant.MissionID : 'mission-' + randomUUID();
      const profile = config.profiles.find(item => item.ProfileID === profileID);
      const route = budget && profile ? await budget.routePreflight(target,[profile],1,{newMission:true}) : null;
      const admission = !budget ? 'NOT_CONFIGURED' : route?.Allowed === true ? 'APPROVED' : route?.Allowed === false ? 'DENIED' : 'UNKNOWN';
      return { SupervisorEnabled:runningPlanningEnabled, ProfileID:profileID, ProfileReady:ready,
        RestartPending:planningRestartPending, Configured:Boolean(budget), Admission:admission,
        Allowed:runningPlanningEnabled === true && ready && admission === 'APPROVED' };
    },
    updateAiTeam: (change) => {
      const operation = configWrites.then(async () => {
        const current = await aiTeam();
        if (change.action === 'stagePlanning') {
          const status = scheduler.status();
          if (status.ActiveMissions.length || status.QueuedMissions.length) throw new Error('Controller must be idle');
        }
        const next = await saveAiTeam(configPath, change,
          new Map(current.profiles.map((profile) => [profile.ProfileID, profile])));
        config.profiles.splice(0, config.profiles.length, ...next.profiles);
        planningRestartPending = !runningPlanningEnabled && next.supervisor.enabled;
        Object.assign(config, { ...next, supervisor:{...next.supervisor,enabled:runningPlanningEnabled}, profiles: config.profiles });
        return aiTeam();
      });
      configWrites = operation.catch(() => {});
      return operation;
    },
    promptTemplates: () => promptTemplates.map(({ TemplateID, Title }) => ({ TemplateID, Title })),
    promptTemplate: (id) => templateByID(id),
    chatHistory: (projectID) => {
      registeredProject(projectID);
      return chat.list(projectID);
    },
    chatSend: (question, { projectID, requestedProfile = null, meta = {} } = {}) => {
      const project = registeredProject(projectID, true);
      return chat.send(project, question, requestedProfile, meta);
    },
    chatRetry: (messageID, { projectID, requestedProfile = null, meta = {} } = {}) => {
      const project = registeredProject(projectID, true);
      return chat.retry(project, messageID, requestedProfile, meta);
    },
    projectContext: (projectID) => contexts.read(registeredProject(projectID)),
    refreshProjectContext: (projectID) => contexts.refresh(registeredProject(projectID)),
    inspectProjectMemory: async (projectID) => ({ ProjectID: projectID, Entries: await memories.inspect(registeredProject(projectID)) }),
    retrieveProjectMemory: async (projectID, options) => ({
      ProjectID: projectID, Entries: await memories.retrieve(registeredProject(projectID, true), options) }),
    recordProjectMemory: (projectID, entry, actor) => {
      if (actor !== localOwner) throw new Error('MEMORY_OWNER_AUTHORITY_REQUIRED');
      return memories.record(registeredProject(projectID, true), entry);
    },
    amendProjectMemory: (projectID, amendment, actor) => {
      if (actor !== localOwner) throw new Error('MEMORY_OWNER_AUTHORITY_REQUIRED');
      return memories.amend(registeredProject(projectID, true), amendment);
    },
    registerProject: (project) => {
      const operation = configWrites.then(async () => {
        const next = { ...config, projects: [...config.projects, project] };
        validateJinkaConfig(next);
        const temporary = `${configPath}.${process.pid}.tmp`;
        await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`);
        await rename(temporary, configPath);
        config.projects.push(project);
        return projects.register(project);
      });
      configWrites = operation.catch(() => {});
      return operation;
    },
    submit: async (text, options = {}) => {
      const project = projects.get(options.projectID);
      if (project?.IntegrationPolicy === 'ONE_TIME_CANDIDATE') {
        await candidatePreflight(project);
        await councilGate(project);
        if (s01Mission(grant.MissionID)) {
          const {loadWalkthrough}=await import('./s01-walkthrough.js');
          const story=await loadWalkthrough();
          if (config.supervisor.profileID!==story.Supervisor ||
              Object.keys(options.workerProfiles ?? {}).length!==Object.keys(story.WorkerProfiles).length ||
              Object.entries(story.WorkerProfiles).some(([role,id])=>options.workerProfiles?.[role]!==id))
            throw new Error('S01 requires its exact Supervisor and four approved Worker assignments');
          const profiles=[story.Supervisor,...Object.values(story.WorkerProfiles)]
            .map(id=>config.profiles.find(profile=>profile.ProfileID===id));
          const route=await budget.routePreflight(grant.MissionID,profiles,s01RequiredRuns(story,grant.MissionID),{newMission:true});
          if (!route.Allowed) throw new Error('S01 subscription capacity unavailable before submit');
          if (recoveredS01(grant.MissionID)) {
            const recoveredPlan=await recoverS01Plan(path('missions'),story);
            if (recoveredPlan.PlanSHA256!==grant.RecoveredPlanSHA256) throw Error('Recovered plan digest mismatch');
            options={...options,recoveredPlan};
          }
        }
        if (options.budgetUsd !== undefined || options.budgetPolicy !== undefined)
          throw new Error('S01 uses its existing bound budget policy');
        const digest = createHash('sha256').update(text).digest('hex');
        options = {...options, atomic:false, candidateMissionID:grant.MissionID,
          claimCandidate:directory=>candidateFor(project).claim(grant.MissionID,digest,directory)};
      }
      const created = await prompts.submit(text, options);
      await saveCheckpoint(created.state);
      const { completion } = await schedule(created.record, created.project, options.workers);
      return { MissionID: created.record.MissionID, PromptID: created.record.PromptID,
        ProjectID: created.record.ProjectID, completion };
    },
    reuse: async (projectID, promptID) => {
      registeredProject(projectID);
      const created = await prompts.reuse(projectID, promptID);
      return { MissionID: created.record.MissionID, PromptID: created.record.PromptID,
        ProjectID: projectID, completion: (await schedule(created.record, created.project)).completion };
    },
    missionStatus: async (id) => ({ ...await mission(id).load(),
      SupervisorExecutions: await supervisorExecutions(mission(id).directory()).replay(),
      PresentationBudget: await recordedBudgetView(mission(id).directory(),id).catch(() => null) }),
    authenticateWorkerControl: (token) => authority?.authenticate(token),
    missionSignal: async (id, { projectID, messageID, taskID, text, action = 'send', type }, actor = localOwner) => {
      const store = mission(id);
      const state = await store.load();
      const worker = actor !== localOwner;
      if (worker && (!activeWorker(actor, state) || action !== 'send' || !workerSignalTypes.includes(type))) {
        throw new Error('SIGNAL_AUTHORITY_REQUIRED');
      }
      if (!projectID || state.ProjectID !== projectID || !projects.get(projectID)?.Enabled) {
        throw new Error('SIGNAL_AUTHORITY_REQUIRED');
      }
      if (typeof messageID !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(messageID)) {
        throw new Error('INVALID_MESSAGE_ID');
      }
      const inbox = signals(store);
      if (action === 'cancel') return inbox.transition(messageID, 'CANCELLED', { FailureReason: 'OWNER_CANCELLED' });
      if (action !== 'send') throw new Error('INVALID_SIGNAL_ACTION');
      const task = state.Tasks.find((entry) => entry.TaskID === taskID && entry.Kind !== 'integration');
      if (worker && (!task || taskID !== actor.TaskID && !task.Dependencies.includes(actor.TaskID))) {
        throw new Error('WORKER_SIGNAL_TARGET_DENIED');
      }
      if (!task) throw new Error('UNKNOWN_SIGNAL_TASK');
      if (worker && (typeof text !== 'string' || Buffer.byteLength(text) > 1024)) throw new Error('WORKER_SIGNAL_TEXT_DENIED');
      return inbox.queue({ missionID: id, taskID, messageID, text, sender: actor.Identity, type: worker ? type : null,
        authorization: { ...commandAuthorization(actor, projectID), FinancialAuthority: 'UNCHANGED' },
        authorize: worker ? async () => {
          if (!activeWorker(actor, await store.load())) throw new Error('WORKER_ATTEMPT_INACTIVE');
        } : undefined });
    },
    missionUpdate: async (id, request, actor = localOwner) => {
      const store = mission(id);
      const project = projects.get(request.projectID);
      const decision = await store.controlUpdate(request, { actor, projectEnabled: project?.Enabled,
        resumeAuthorized: Boolean(executor) || Boolean(budget) &&
          process.platform === 'win32' && [undefined, 'job-object'].includes(config.agent.processContainment),
        unsettledBudget: actor === localOwner && request.type === 'RESUME_REQUESTED' && await unsettledDispatch(id) });
      if (decision.Decision !== 'ACCEPTED') return decision;
      if (decision.Type === 'CHANGE_PRIORITY' && !decision.TaskID) {
        scheduler.reprioritize(id, (await store.load()).Control.Priority);
      }
      if (decision.Type === 'RESUME_REQUESTED' && !controlScheduling.has(id)) {
        controlScheduling.add(id);
        try {
          await scheduler.waitForRelease(id);
          const state = await store.load();
          if (state.Control?.ResumeRequest === decision.UpdateID &&
            !scheduler.status().QueuedMissions.includes(id)) {
            requireWorkerIsolation();
            const held = heldQueue.get(id);
            await schedule({ MissionID: id, controlResumeID: decision.UpdateID }, project, held?.Workers);
            heldQueue.delete(id);
          }
        } finally { controlScheduling.delete(id); }
      }
      return decision;
    },
    missionQuery: async (id, projectID, actor = localOwner) => {
      const store = mission(id);
      const state = await store.load();
      if (!projectID || state.ProjectID !== projectID) throw new Error('PROJECT_SCOPE_DENIED');
      if (actor !== localOwner) {
        if (!activeWorker(actor, state) || !projects.get(projectID)?.Enabled) throw new Error('WORKER_ATTEMPT_INACTIVE');
        const task = state.Tasks.find((entry) => entry.TaskID === actor.TaskID);
        const outgoing = (await signals(store).history()).filter((entry) =>
          entry.AuthorizationScope?.ExecutionID === actor.ExecutionID);
        return { MissionID: id, ProjectID: projectID, Status: state.Status, PolicyVersion: actor.PolicyVersion,
          Task: { TaskID: task.TaskID, ExecutionID: task.ExecutionID, Attempt: task.Attempt, Status: task.Status,
            Blocker: task.WorkerBlocker?.ExecutionID === actor.ExecutionID ? task.WorkerBlocker.Reported : null },
          Signals: outgoing.map(({ MessageID, TaskID, Type, DeliveryStatus }) => ({ MessageID, TaskID, Type, DeliveryStatus })) };
      }
      const [inbox, recent, operations, output] = await Promise.all([
        signals(store).history(),
        checkpoint(projectID, id).recent(),
        readOperationJournal(store.directory()),
        readExecutionJournal(join(store.directory(), 'output.jsonl'), { strict: true })
      ]);
      const verification = output.filter((event) => event?.Provenance === 'executor' &&
        ['TEST_COMPLETED', 'WORKTREE_SNAPSHOT'].includes(event.EventType) &&
        state.Tasks.some((task) => task.TaskID === event.TaskID && task.ExecutionID === event.ExecutionID))
        .slice(-40).map(({ TaskID, ExecutionID, Sequence, EventType, Payload }) => ({ TaskID, ExecutionID, Sequence, EventType,
          ...(EventType === 'TEST_COMPLETED' ? { Command: Payload?.command, ExitCode: Payload?.exitCode } :
            { HEAD: Payload?.HEAD, Fingerprint: Payload?.Fingerprint, Complete: Payload?.Complete }) }));
      const dependencyDrift = dependencyDriftDiagnostics(state);
      const active = scheduler.status().ActiveMissions.includes(id);
      const activeWorkers = active ? state.Tasks.filter((task) => ['CLAIMED', 'RUNNING', 'REVIEW'].includes(task.Status) &&
        task.Kind !== 'integration').map(({ TaskID, WorkerID, ExecutionID, Status, WorkerHealth }) =>
        ({ TaskID, WorkerID, ExecutionID, Status, WorkerHealth })) : [];
      return { MissionID: id, ProjectID: projectID, Status: state.Status, ActiveWorkers: activeWorkers,
        Tasks: state.Tasks.map(({ TaskID, Status, Priority, ExcludedPaths, Verification, AcceptanceGate, WorkerHealth, ResultArtifacts }) =>
          ({ TaskID, Status, Priority, ExcludedPaths, Verification, AcceptanceGate, WorkerHealth, ResultArtifacts })),
        ...(dependencyDrift.length ? { DependencyDrift: dependencyDrift } : {}),
        VerificationEvidence: verification, VerificationJournalIntact: !output.some((event) => event?.Corrupt),
        Signals: inbox.map((message) => message.DeliveryStatus === 'DISPATCHING' &&
          !activeWorkers.some((worker) => worker.ExecutionID === message.ExecutionID) ?
          { ...message, DeliveryStatus: 'DELIVERY_UNCERTAIN' } : message),
        PendingSignals: inbox.filter((message) => message.DeliveryStatus === 'QUEUED').map((message) => message.MessageID),
        Updates: state.ControlUpdates ?? [], Control: state.Control ?? {},
        BudgetUncertainty: { Configured: Boolean(budget), Requests: uncertainRequests(id).map(({ RequestID, State, Currency, ReservedCost }) =>
          ({ RequestID, State, Currency, ReservedCostUnits: ReservedCost })) },
        Recovery: { Status: state.Status, HeldSinceRestart: heldQueue.has(id),
          JournalFindings: operations.Findings,
          UnsettledOperations: Object.values(operations.Operations).filter((event) => ['STARTED', 'UNCERTAIN'].includes(event.State)) },
        RecentCheckpoints: recent };
    },
    taskLog: async (id, taskID) => {
      const task = (await mission(id).load()).Tasks.find((entry) => entry.TaskID === taskID);
      if (!task) throw new Error(`Unknown task: ${taskID}`);
      if (!task.LogPath) return 'No task log available';
      const delta = relative(mission(id).directory(), task.LogPath);
      if (delta.startsWith('..') || isAbsolute(delta)) throw new Error('Task log is outside the mission directory');
      try { return (await readFile(task.LogPath, 'utf8')).slice(-65536); }
      catch (error) { if (error.code === 'ENOENT') return 'Log pending'; throw error; }
    },
    outputReplay: (id, options = {}) => missionOutputStore(join(mission(id).directory(), 'output.jsonl')).replay(options),
    outputWait: (id, options = {}) => missionOutputStore(join(mission(id).directory(), 'output.jsonl')).wait(options),
    agentInbox: (id, agentID) => agentInbox(mission(id).directory(), agentID).history(),
    agentMessage: async (id, agentID, text) => {
      const state = await mission(id).load();
      const source = state.Tasks.filter((task) => task.WorkerID?.toUpperCase() === agentID.toUpperCase() ||
        task.Attempts?.some((attempt) => attempt.AgentID?.toUpperCase() === agentID.toUpperCase())).at(-1);
      const known = agentID === 'SUPERVISOR' || state.Tasks.some((task) => task.WorkerID?.toUpperCase() === agentID.toUpperCase() ||
        task.Attempts?.some((attempt) => attempt.AgentID?.toUpperCase() === agentID.toUpperCase()));
      if (!known) throw new Error(`Unknown agent: ${agentID}`);
      const record = await agentInbox(mission(id).directory(), agentID.toUpperCase()).queue({ missionID: id,
        taskID: source?.TaskID ?? null, executionID: source?.Attempts?.at(-1)?.ExecutionID ?? null, text });
      await missionOutputStore(join(mission(id).directory(), 'output.jsonl')).append({ MissionID: id,
        TaskID: null, WorkerID: null, ExecutionID: null, Provider: 'owner', RequestedModel: null,
        RuntimeModel: null, ProfileID: null, EventType: 'OWNER_MESSAGE', Payload: { AgentID: agentID, Text: text },
        Provenance: 'owner' });
      return { ...record, Capability: runtimeMessageCapability('UNKNOWN') };
    },
    agentFollowUp: async (id, agentID) => {
      requireWorkerIsolation();
      if (!/^WORKER-\d+$/i.test(agentID)) throw new Error('Follow-up requires a worker ID');
      if (followUpPending.has(id) || scheduler.status().ActiveMissions.includes(id) ||
        scheduler.status().QueuedMissions.includes(id)) throw new Error(`Mission already active: ${id}`);
      followUpPending.add(id);
      try {
        const store = mission(id);
        const release = await missionLock(store.directory()).acquire();
        let project;
        let nextTaskID;
        try {
          const state = await store.load();
          if (state.Status !== 'SUCCESS') throw new Error(`Mission is not completed: ${id}`);
          const source = state.Tasks.filter((task) => task.Status === 'SUCCESS' &&
            task.Attempts?.some((attempt) => attempt.AgentID?.toUpperCase() === agentID.toUpperCase())).at(-1);
          if (!source?.GitWorktree || !source.AssignedProfileID) throw new Error(`No completed worker worktree: ${agentID}`);
          selectJinkaProfile(config, { profileID: source.AssignedProfileID });
          const pending = (await agentInbox(store.directory(), agentID.toUpperCase()).pending())
            .filter((message) => message.TaskID === source.TaskID);
          if (!pending.length) throw new Error(`No queued message for ${agentID}`);
          project = projects.get(state.ProjectID);
          if (!project) throw new Error(`Unknown project: ${state.ProjectID}`);
          const previous = JSON.stringify({ TaskID: source.TaskID, ExecutionID: source.ExecutionID,
            Status: source.Status, Verification: source.Verification, Evidence: source.VerifiedEvidence });
          nextTaskID = `followup-${randomUUID()}`;
          await queueJournal.enqueued({ MissionID: id, ProjectID: state.ProjectID, Workers: 1,
            TaskID: nextTaskID, Resume: true, FollowUp: true });
          const planned = await store.beginFollowUp({ TaskID: nextTaskID, sourceID: source.TaskID,
            agentID: agentID.toUpperCase(), messageIDs: pending.map((message) => message.MessageID),
            Description: `Continue the prior task in its existing worktree. Inspect existing files before editing.\nPrior recorded response:\n${previous}` });
          await saveCheckpoint(planned);
        } finally { await release(); }
        return { MissionID: id, TaskID: nextTaskID,
          completion: (await schedule({ MissionID: id, taskID: nextTaskID, resume: true, followUp: true,
            journaled: true }, project, 1)).completion };
      } finally { followUpPending.delete(id); }
    },
    missionTree: async (id, options) => missionTree(await mission(id).load(), options),
    history: (projectID) => {
      registeredProject(projectID);
      return promptHistory(path('projectData'), projectID);
    },
    worktrees: (projectID) => {
      const project = registeredProject(projectID);
      return missionWorktrees(project.GitRepository, join(path('worktrees'), projectID)).list();
    },
    worktreeDiff: async (id, taskID, page) => {
      const state = await mission(id).load();
      const task = state.Tasks.find(item => item.TaskID === taskID);
      if (!task) throw new Error(`Unknown task: ${taskID}`);
      const project = projects.get(state.ProjectID);
      if (!project) throw new Error(`Unknown project: ${state.ProjectID}`);
      const journal = task.VerifiedEvidence?.AcceptedHead ? null : await readOperationJournal(mission(id).directory());
      const [commit, base] = taskCommitRange(id,task,journal);
      return missionWorktrees(project.GitRepository, join(path('worktrees'), state.ProjectID)).diff(id,taskID,commit,base,page);
    },
    pause: async (id, reason = 'OWNER_PAUSE') => {
      if (!scheduler.stop(id, reason)) throw new Error(`Mission is not active: ${id}`);
      return { MissionID: id, Pausing: true };
    },
    pauseAll: async (reason = 'OWNER_SHUTDOWN') => {
      scheduler.pause();
      const current = scheduler.status();
      for (const id of current.ActiveMissions) scheduler.stop(id, reason);
      for (const id of current.QueuedMissions) { await mission(id).pause(reason);
        await saveCheckpoint(await mission(id).load()); }
      return { Active: current.ActiveMissions, Queued: current.QueuedMissions };
    },
    verifyCheckpoint: async (id) => {
      const state = await mission(id).load();
      const saved = await checkpoint(state.ProjectID, id).load();
      if (saved.snapshot.Status !== state.Status) throw new Error(`Checkpoint status mismatch: ${id}`);
      return saved.manifest;
    },
    checkpoints: () => listMissionCheckpoints(checkpointBase),
    recovery,
    recoverSessions,
    resumePreview: async (id, taskID = null) => {
      const state = await mission(id).load();
      const task = state.Tasks.find((item) => item.Status !== 'SUCCESS' && (!taskID || item.TaskID === taskID));
      if (!task) throw new Error(`No unfinished task to preview: ${id}`);
      await saveCheckpoint(state);
      const saved = await checkpoint(state.ProjectID, id).load();
      const events = (await missionOutputStore(join(mission(id).directory(), 'output.jsonl')).replay()).events;
      return { MissionID: id, TaskID: task.TaskID,
        Prompt: await checkpoint(state.ProjectID, id).resumeContext(task, saved.snapshot, events) };
    },
    reconcileInterruptedCoding: async ({ missionID, projectID }) => {
      if (!budget || missionID!==s01SeventhMissionID || grant?.MissionID!==missionID || grant.ProjectID!==projectID)
        throw new Error('Interrupted dispatch recovery requires the S01 owner scope');
      const store=mission(missionID);
      const release=await missionLock(store.directory()).acquire();
      try {
        const state=await store.load();
        if (state.ProjectID!==projectID || state.Status!=='FAILED' ||
            scheduler.status().ActiveMissions.includes(missionID) || scheduler.status().QueuedMissions.includes(missionID))
          throw new Error('S01 is not stopped at the expected gate');
        if (state.InterruptedDispatchRecovery) return state.InterruptedDispatchRecovery;
        const task=state.Tasks.find(task=>task.TaskID==='coding');
        const execution=task?.ExecutionID, outcome=task?.ProcessOutcome;
        const operations=await readOperationJournal(store.directory());
        const dispatch=operations.Operations['worker:'+execution];
        const charges=[...budget.replay().values()].filter(row=>row.MissionID===missionID && row.ExecutionID===execution);
        if (operations.Findings.length || task?.Status!=='FAILED' || outcome?.TerminationReason!=='TIMED_OUT' ||
            outcome?.ExecutionID!==execution || outcome?.State!=='EXITED' || !outcome.CleanupVerified || outcome.RecoveryRequired ||
            dispatch?.TaskID!=='coding' || dispatch.MissionID!==missionID || dispatch.ExecutionID!==execution || dispatch.State!=='UNCERTAIN' ||
            charges.length!==1 || charges[0].State!=='UNKNOWN' || charges[0].BillingClass!=='CLI_SUBSCRIPTION')
          throw new Error('Interrupted worker receipts are incomplete');
        try { process.kill(outcome.ProcessID,0); throw new Error('Original worker PID is in use'); }
        catch (error) { if (error.code!=='ESRCH') throw error; }
        const events=(await recoveryOutput(store))?.filter(event=>event.MissionID===missionID &&
          event.TaskID==='coding' && event.ExecutionID===execution);
        const starts=events?.filter(event=>event.Provenance==='stdout' && event.Payload?.type==='thread.started');
        if (starts?.length!==1 || events.some(event=>event.EventType==='TURN_COMPLETED') ||
            !events.some(event=>event.EventType==='PROCESS_EXITED' && event.Provenance==='process' && event.Payload.exitCode===130))
          throw new Error('Interrupted worker event provenance is incomplete');
        const thread=starts[0].Payload.thread_id;
        const turn=await codexTurnModel(thread,{Provider:'openai',StartedAt:task.StartedAt,FinishedAt:task.FinishedAt});
        if (!turn?.turn) throw new Error('Original Codex turn identity is not available');
        const read=await readCodexInterruptedTurn(config.agent.executable || 'codex',thread,turn.turn);
        const receipt={...read,ExecutionID:execution,TaskID:'coding',DispatchOperationID:dispatch.OperationID,
          RequestID:charges[0].RequestID,ChargeState:'UNKNOWN',LaunchRetained:true,
          WorkerExecutionPolicy:{WorkerMaxWallTimeMs:600000,Source:'OWNER_S01_RECOVERY_REVISION',
            VerificationCommandTimeoutMs:config.mission.taskTimeoutMs}};
        await store.recordInterruptedDispatch(receipt);
        await saveCheckpoint(await store.load());
        return receipt;
      } finally { await release(); }
    },
    recoverInterruptedWorkerAcceptance: async ({ missionID, projectID, taskID, operationID }) => {
      if (!budget || !commitmentsEnabled || !grant || !recoveredS01(missionID) ||
          missionID!==grant.MissionID || projectID!==grant.ProjectID)
        throw new Error('Worker acceptance recovery requires the scoped candidate grant');
      if (scheduler.status().ActiveMissions.includes(missionID) || scheduler.status().QueuedMissions.includes(missionID))
        throw new Error('Mission already active');
      const store = mission(missionID);
      const release = await missionLock(store.directory()).acquire();
      try {
        await requireSettledBudget(missionID);
        const state = await store.load();
        const project = projects.get(state.ProjectID);
        const candidate = candidateFor(project);
        const deadline = Date.parse(state.ResourceLimits?.DeadlineAt);
        if (!candidate || state.ProjectID!==projectID || state.Control?.PauseRequest ||
            !Number.isFinite(deadline) || deadline <= Date.now())
          throw new Error('Worker acceptance recovery requires an active candidate resource envelope');
        const used = JSON.parse(await readFile(join(store.directory(),'candidate-grant.json'),'utf8'));
        if (!Object.entries(grant).every(([key,value])=>used[key]===value))
          throw new Error('Persisted candidate grant does not match the Controller');
        const {loadWalkthrough}=await import('./s01-walkthrough.js');
        const approved = await recoverS01Plan(path('missions'), await loadWalkthrough());
        const decision = await council.result(grant.CouncilID);
        if (!matchesPublishedPlan(state,approved,grant) || decision.Status!=='ACCEPTED' || decision.Rehearsal ||
            decision.MissionID!==missionID || decision.ProjectID!==projectID || decision.ReviewPlanSHA256!==approved.PlanSHA256)
          throw new Error('Candidate plan or owner decision binding mismatch');
        const task = state.Tasks.find(row=>row.TaskID===taskID && row.Kind!=='integration');
        if (!task || !budget.usage(missionID).Calls.some(call=>call.ExecutionID===task.ExecutionID &&
            call.State==='SETTLED' && call.ResourceType==='WORKER_RUN'))
          throw new Error('No settled execution for the selected worker');
        const result = await recoverWorkerAcceptance({store,state,task,operationID,candidate,reviewer:commitmentsEnabled.reviewer});
        await saveCheckpoint(await store.load());
        return result;
      } finally { await release(); }
    },
    resumeCheck: async (id, taskID = null) => {
      if (scheduler.status().ActiveMissions.includes(id) || scheduler.status().QueuedMissions.includes(id)) {
        throw new Error(`Mission already active: ${id}`);
      }
      await requireSettledBudget(id);
      await requireReconciledGit(mission(id));
      if (!await recoveryOutput(mission(id))) throw new Error('RECOVERY_REQUIRED: corrupt execution journal');
      await supervisorExecutions(mission(id).directory()).replay();
      const state = await mission(id).load();
      if (state.Control?.PauseRequest) throw new Error('Use RESUME_REQUESTED to resume a controlled pause');
      if (!['PAUSED', 'RECOVERY_REQUIRED', 'STUCK', 'FAILED'].includes(state.Status)) {
        throw new Error(`Mission is not resumable: ${id} (${state.Status})`);
      }
      const tasks = state.Tasks.filter((task) => task.Status !== 'SUCCESS' && (!taskID || task.TaskID === taskID));
      if (!tasks.length && !completingReview(state, taskID)) throw new Error(`No unfinished task to resume: ${id}`);
      for (const task of tasks) {
        selectJinkaProfile(config, { profileID: task.AssignedProfileID });
        if (task.ProcessOutcome?.RecoveryRequired) throw new Error('RECOVERY_REQUIRED: process cleanup needs reconciliation');
        const pid = task.Attempts?.at(-1)?.ProcessID;
        if (pid) { try { process.kill(pid, 0); throw new Error(`Previous agent process may still run: ${pid}`); }
          catch (error) { if (error.code !== 'ESRCH') throw error; } }
      }
      return { MissionID: id, TaskIDs: tasks.map((task) => task.TaskID) };
    },
    resume: async (id, taskID = null, resumePrompt = null) => {
      if (scheduler.status().ActiveMissions.includes(id) || scheduler.status().QueuedMissions.includes(id)) {
        throw new Error(`Mission already active: ${id}`);
      }
      requireWorkerIsolation();
      await requireSettledBudget(id);
      await requireReconciledGit(mission(id));
      if (!await recoveryOutput(mission(id))) throw new Error('RECOVERY_REQUIRED: corrupt execution journal');
      await supervisorExecutions(mission(id).directory()).replay();
      if ((await mission(id).load()).Control?.PauseRequest) {
        throw new Error('Use RESUME_REQUESTED to resume a controlled pause');
      }
      if (heldQueue.has(id)) {
        const held = heldQueue.get(id); heldQueue.delete(id);
        const project = projects.get(held.ProjectID);
        if (!project) throw new Error(`Unknown mission project: ${held.ProjectID}`);
        return (await schedule({ MissionID: id, taskID: held.TaskID, resume: held.Resume, followUp: held.FollowUp },
          project, held.Workers ?? undefined)).completion;
      }
      if (scheduler.status().ActiveMissions.includes(id) || scheduler.status().QueuedMissions.includes(id)) {
        throw new Error(`Mission already active: ${id}`);
      }
      const state = await mission(id).load();
      const project = projects.get(state.ProjectID);
      if (!project) throw new Error(`Unknown mission project: ${state.ProjectID}`);
      if (!['PAUSED', 'RECOVERY_REQUIRED', 'STUCK', 'FAILED'].includes(state.Status)) {
        throw new Error(`Mission is not resumable: ${id} (${state.Status})`);
      }
      const unfinished = state.Tasks.filter((task) => task.Status !== 'SUCCESS' && (!taskID || task.TaskID === taskID));
      if (!unfinished.length && !completingReview(state, taskID)) throw new Error(`No unfinished task to resume: ${id}`);
      for (const task of unfinished) {
        selectJinkaProfile(config, { profileID: task.AssignedProfileID });
        if (task.ProcessOutcome?.RecoveryRequired) throw new Error('RECOVERY_REQUIRED: process cleanup needs reconciliation');
        const previous = task.Attempts?.at(-1);
        if (previous?.ProcessID) {
          try { process.kill(previous.ProcessID, 0); throw new Error(`Previous agent process may still run: ${previous.ProcessID}`); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
      }
      await saveCheckpoint(state);
      const saved = await checkpoint(state.ProjectID, id).load();
      for (const task of unfinished) {
        const text = resumePrompt && (!taskID || task.TaskID === taskID) ? resumePrompt :
          checkpoint(state.ProjectID, id).scopedResume(task, saved.snapshot);
        await mission(id).patch(task.TaskID, { ResumePrompt: text, ResumePromptScoped: true });
      }
      await mission(id).setStatus('RESUMING');
      await saveCheckpoint(await mission(id).load());
      const followUp = unfinished.length === 1 && Boolean(unfinished[0].FollowUpOfTaskID);
      return (await schedule({ MissionID: id, taskID: followUp ? unfinished[0].TaskID : taskID, resume: true, followUp },
        project)).completion;
    },
    scheduleRetry,
    retry: async (id, taskID, profileID = null) => (await scheduleRetry(id, taskID, profileID)).completion,
    merge: async (id, taskID) => {
      if (scheduler.status().ActiveMissions.includes(id)) throw new Error(`Mission is active: ${id}`);
      const store = mission(id);
      const release = await missionLock(store.directory()).acquire();
      try {
        const state = await store.load();
        const project = projects.get(state.ProjectID);
        if (!project) throw new Error(`Unknown mission project: ${state.ProjectID}`);
        const limits = budget ? await budget.limits(id) : null;
        const deadline = timeLimitSignal(missionDeadline(limits?.Binding));
        const signal = deadline ?? new AbortController().signal;
        signal.throwIfAborted();
        const result = await missionIntegration(store, project.GitRepository, join(path('worktrees'), project.ProjectID),
          { baseRef: project.DefaultBranch, contain: Boolean(deadline),
            processContainment: config.agent.processContainment }).run(taskID, signal).catch(async (error) => {
          if (error.gitRecoveryRequired) await store.setStatus('RECOVERY_REQUIRED');
          throw error;
        });
        if (result.status === 'SUCCESS') {
          const finished = await store.load();
          if (finished.Tasks.every((task) => task.Status === 'SUCCESS')) {
            const projectMemory = await retrieveProjectMemory(project, { query: finished.Wish, paths: [] });
            const decision = await supervisor.accept(finished, { projectRoot: project.RootDirectory, store, signal, projectMemory });
            const status = decision.accepted ? 'SUCCESS' : 'FAILED';
            await store.setStatus(status);
            if (finished.PromptID) await promptHistory(path('projectData'), project.ProjectID).append({
              PromptID: finished.PromptID, Status: status, ResultSummary: decision.reason ?? status });
          }
        }
        return result;
      } finally { await release(); }
    },
    status: async () => ({ ...scheduler.status(), HeldQueuedMissions: [...heldQueue.keys()],
      MaxWorkers: config.multiMission.GlobalMaxWorkers, PoolSize: config.multiMission.GlobalMaxWorkers,
      ReservedSlots: scheduler.status().ActiveWorkers, RunningProcesses: processes.running().length,
      Quota: { ...accounting.status(), DefaultMissionBudgetUSD: DEFAULT_MISSION_BUDGET_USD, BudgetLedger: await budgetStatus() } }),
    modelReputation: (mode='ranking',selectors=[]) => {
      const profiles=config.profiles.filter(profile=>!profileDisabled(profile) &&
        (!selectors.length || selectors.includes(profile.ProfileID) || selectors.includes(profile.ModelID)));
      const rows=mode==='rules'?[]:reputation.report(profiles,{history:mode==='history'});
      rows.sort((a,b)=>(b.InternalAdjustedScore??-1)-(a.InternalAdjustedScore??-1) || b.EvidenceCount-a.EvidenceCount ||
        a.ProfileID.localeCompare(b.ProfileID));
      return {Mode:mode,Snapshot:reputation.snapshot,Rules:reputation.rules,
        Profiles:selectors.length || mode==='compare'?rows:rows.filter(row=>row.ExternalMeasurements.length || row.EvidenceCount)};
    },
    candidatePreflight: async projectID => {
      const project=projects.get(projectID);
      return {...await candidatePreflight(project), Council:await councilGate(project).catch(error=>({Blocked:error.message}))};
    },
    budgetRoutePreflight: (missionID,profileIDs,runs) => {
      if (!budget || !Array.isArray(profileIDs)) throw new Error('BUDGET_ROUTE_PREFLIGHT_UNAVAILABLE');
      return budget.routePreflight(missionID,profileIDs.map(id=>config.profiles.find(p=>p.ProfileID===id)),runs,
        {newMission:missionID===grant?.MissionID});
    },
    budgetUsage: missionID => {
      if (!budget) throw new Error('BUDGET_LEDGER_NOT_CONFIGURED');
      return budget.usage(missionID);
    },
    goalWorkerRecords: () => budget?.replay() ?? new Map(),
    bindGoalDispatch: options => modelDispatch({ ...options, ledger: budget, synthetic: false }),
    goalBudgetSettled: execution => budget ? goalReservationSettled(budget, execution) : false,
    goalBudgetPending: execution => budget ? goalReservationPending(budget, execution) : false,
    goalQuotaCommitments: () => budget?.readQuotaCommitments() ?? null,
    configureGovernance: (missionID,policy,version) => {
      if (!budget) throw new Error('BUDGET_LEDGER_NOT_CONFIGURED');
      return budget.configureGovernance(missionID,policy,version,'LOCAL_AUTHENTICATED_OWNER');
    },
    budgetStatus, budgetLimits, saveBudgetLimits, publishBudgetAuthority, budgetAuthority: () => publishedAuthority,
    agents: () => config.profiles.filter((profile) => !profileDisabled(profile) && profile.Enabled !== false && profile.AuthStatus === 'CONFIRMED' && profile.Availability === 'AVAILABLE')
      .map((profile) => ({ ProfileID: profile.ProfileID, Provider: profile.Provider, Runtime: profile.Runtime,
        ModelID: profile.ModelID, Tier: profile.Tier, ReasoningEffort: profile.ReasoningEffort,
        SpeedVariant: profile.SpeedVariant, AuthStatus: profile.AuthStatus }))
  });
};


