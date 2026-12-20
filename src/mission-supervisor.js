// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { s01Mission, s01PlanningAttempts, verifyS01Plan } from './s01-planning-contract.js';
import { missionTask } from './mission-state.js';
import { selectJinkaProfile } from './jinka-config.js';
import { supervisorExecutions } from './mission-supervisor-executions.js';
import { planTaskContext } from './mission-context.js';
import { acceptancePlan } from './mission-executor.js';
import { validateWorkerEstimate, validateWorkerPlanDeadlines } from './mission-resources.js';
import { acceptedEvidenceFindings, finalReviewBinding } from './mission-commitments.js';
import { supervisorPlanningDisabledLines } from './mission-supervisor-guidance.js';

const normalize = (text) => text.trim().toLowerCase().replace(/\s+/g, ' ');
export const checkPlan = (tasks, { maxTasks, maxDepth, contract }) => {
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > maxTasks) throw new Error('Invalid supervisor task count');
  const ids = new Set();
  const titles = new Set();
  for (const input of tasks) {
    const task = missionTask(input);
    if (typeof task.Title !== 'string' || !task.Title.trim()) throw new Error(`Task lacks title: ${task.TaskID}`);
    if (ids.has(task.TaskID) || titles.has(normalize(task.Title))) throw new Error(`Duplicate supervisor task: ${task.TaskID}`);
    ids.add(task.TaskID);
    titles.add(normalize(task.Title));
    if (!['coding', 'test', 'integration', 'review'].includes(task.Kind)) throw new Error(`Unknown task kind: ${task.Kind}`);
    if (!Array.isArray(input.Acceptance?.artifacts) || !Array.isArray(input.Acceptance?.tests)) throw new Error(`Task lacks acceptance criteria: ${task.TaskID}`);
    let planned;
    try {
      planned = acceptancePlan(input.Acceptance,{contract});
    } catch (error) {
      throw new Error(`${task.TaskID} ${error.message}`, {cause:error});
    }
    if ((task.Kind ?? 'coding') === 'test' && planned.commands.length === 0) {
      throw new Error(`Test task ${task.TaskID} requires an executable acceptance command`);
    }
  }
  const byID = new Map(tasks.map((task) => [task.TaskID, task]));
  const hasCoding = (id, seen = new Set()) => {
    if (seen.has(id)) return false;
    seen.add(id);
    const task = byID.get(id);
    if (!task) return false;
    if ((task.Kind ?? 'coding') === 'coding') return true;
    return (task.Dependencies ?? []).some((dep) => hasCoding(dep, seen));
  };
  for (const task of tasks) {
    if (['test', 'review', 'integration'].includes(task.Kind ?? 'coding') &&
      !(task.Dependencies ?? []).some((dep) => hasCoding(dep))) {
      throw new Error(`Task ${task.TaskID} must depend on a coding task`);
    }
  }
  const depth = (id, trail = new Set()) => {
    if (trail.has(id)) throw new Error(`Task hierarchy loop: ${id}`);
    const task = byID.get(id);
    if (!task) throw new Error(`Unknown task reference: ${id}`);
    return task.ParentTaskID ? 1 + depth(task.ParentTaskID, new Set([...trail, id])) : 1;
  };
  for (const task of tasks) {
    if (depth(task.TaskID) > maxDepth) throw new Error(`Task depth limit exceeded: ${task.TaskID}`);
    for (const dependency of task.Dependencies ?? []) if (!byID.has(dependency)) throw new Error(`Unknown dependency: ${dependency}`);
  }
  const walk = (id, trail = new Set()) => {
    if (trail.has(id)) throw new Error(`Dependency loop: ${id}`);
    for (const dependency of byID.get(id).Dependencies ?? []) walk(dependency, new Set([...trail, id]));
  };
  for (const task of tasks) walk(task.TaskID);
  return tasks;
};

export const missionSupervisor = (config, supervisor, { maxTasks = 32, maxDepth = 3, beforePlan = () => {}, reputation = null, routingAuthority = null } = {}) => Object.freeze({
  plan: async (store, wish, { atomic = false, profileID = null, projectRoot = null, acceptance = null,
    promptID = null, autoIntegrate = false, projectID = null, projectMemory = [], workerProfiles, resourceLimits = null, signal, estimateHistory = null } = {}) => {
    const previous = await store.load().catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (previous) return previous;
    if (workerProfiles !== undefined) {
      if (atomic || !workerProfiles || typeof workerProfiles !== 'object' || Array.isArray(workerProfiles) ||
          !Object.keys(workerProfiles).length || Object.keys(workerProfiles).length > maxTasks) throw new Error('Invalid Worker assignments');
      for (const [taskID, profileID] of Object.entries(workerProfiles)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u.test(taskID) || typeof profileID !== 'string' || !profileID)
          throw new Error('Invalid Worker assignment');
        selectJinkaProfile(config, { profileID });
      }
    }
    if (atomic) {
      if (acceptance) acceptancePlan(acceptance,{contract:config.commitments?.enabled===true});
      beforePlan();
      const chosen = selectJinkaProfile(config, { profileID: profileID ?? config.agent.profileID });
      return store.create({ Wish: wish, ResourceLimits:resourceLimits, Tasks: [{ TaskID: 'task-1', Title: wish.slice(0, 80), Description: wish,
        AssignedProfileID: chosen.ProfileID, Kind: 'coding', ...planTaskContext({}, wish),
        Acceptance: acceptance ?? { artifacts: [], tests: [] } }] });
    }
    if (!supervisor?.plan) {
      if (config.supervisor.enabled === false)
        throw new Error(supervisorPlanningDisabledLines(config.supervisor.profileID).join(' '));
      throw new Error('Supervisor unavailable for complex mission. Check the configured Supervisor profile and planning adapter.');
    }
    beforePlan();
    const history = supervisorExecutions(store.directory());
    const profile = config.profiles.find((entry) => entry.ProfileID === config.supervisor.profileID);
    const missionID=store.directory().split(/[\\/]/).at(-1);
    const maxAttempts=s01PlanningAttempts(missionID);
    const contract=s01Mission(missionID) || config.commitments?.enabled===true;
    let repair=null;
    let attempt;
    let proposed;
    for (let index=0;index<maxAttempts;index++) {
      signal?.throwIfAborted();
      attempt=await history.start({MissionID:missionID,PromptID:promptID,Phase:'DECOMPOSITION',profile});
      let proposal;
      try {
        proposal=await supervisor.plan(wish,{maxTasks,maxDepth},{projectRoot,projectID,projectMemory,workerProfiles,
          executionID:attempt.ExecutionID,missionID,repair,signal,estimate:Boolean(estimateHistory)});
        proposed=checkPlan(proposal?.tasks,{maxTasks,maxDepth,contract});
        for (const task of proposed) if (task.WorkerEstimate) task.WorkerEstimate=validateWorkerEstimate(task.WorkerEstimate);
        validateWorkerPlanDeadlines(proposed,resourceLimits);
        if (s01Mission(missionID)) {
          verifyS01Plan(proposed,workerProfiles ?? {},value=>acceptancePlan(value,{contract:true}));
          for (const task of proposed) planTaskContext(task,wish);
        }
        for (const id of Object.keys(workerProfiles ?? {})) {
          if (!proposed.some(task=>task.TaskID===id && task.Kind!=='integration'))
            throw new Error('Missing assigned Worker task: '+id);
        }
        break;
      } catch (error) {
        const invalid=proposal!==undefined || error.code==='SUPERVISOR_PLAN_RESPONSE_INVALID';
        await history.finish(attempt,error.processOutcome?.RecoveryRequired?'RECOVERY_REQUIRED':'FAILED',
          {FailureReason:error.message,ProcessOutcome:error.processOutcome ?? null,
            ...(invalid && maxAttempts>1 ? {PlanArtifact:proposal ?? null} : {})});
        if (!invalid || error.processOutcome?.RecoveryRequired || index+1>=maxAttempts) throw error;
        repair={Diagnostics:error.message};
      }
    }
    try {
      const needsRouting = proposed.some(task=>task.Kind!=='integration' && !task.AssignedProfileID &&
        !workerProfiles?.[task.TaskID]);
      const authorizedProfiles=needsRouting ? await routingAuthority?.(attempt.MissionID) : null;
      const tasks = proposed.map((task) => {
        const profileID = task.Kind === 'integration' ?
          (config.workers.poolConfigured ? config.workers.profileIDs[0] : config.agent.profileID) : workerProfiles && Object.hasOwn(workerProfiles, task.TaskID) ? workerProfiles[task.TaskID] : task.AssignedProfileID;
        const selected = selectJinkaProfile(config, profileID ? { profileID } : { tier: task.RequiredTier, reputation:reputation?.({kind:task.Kind,difficulty:task.RequiredTier,
          tools:task.RequiredCapabilities ?? [],largeRepository:task.LargeRepository===true,maxDurationMs:task.MaxDurationMs,maxCost:task.MaxCost}),authorizedProfiles });
        return { ...task, ...planTaskContext(task, wish), AssignedProfileID: selected.ProfileID };
      });
      if (autoIntegrate) {
        const coding = tasks.filter((task) => (task.Kind ?? 'coding') === 'coding');
        if (coding.length > 1 && !tasks.some((task) => task.Kind === 'integration')) {
          const integration = selectJinkaProfile(config, { profileID: config.agent.profileID });
          tasks.push({ TaskID: 'integration', Title: 'Integrate worker branches',
            Description: 'Merge every coding task branch and run the test suite', Kind: 'integration',
            Dependencies: coding.map((task) => task.TaskID), AssignedProfileID: integration.ProfileID,
            Acceptance: { artifacts: [], tests: [{ command: 'node', args: ['--test'] }] } });
          checkPlan(tasks, { maxTasks, maxDepth, contract });
        }
      }
      signal?.throwIfAborted();
      const Estimation=estimateHistory ? await estimateHistory(projectID,tasks.map(missionTask),resourceLimits) : null;
      const state = await store.create({ Wish: wish, Tasks: tasks,ResourceLimits:resourceLimits,Estimation });
      await history.finish(attempt, 'SUCCESS', { PlanArtifact: { tasks } });
      return state;
    } catch (error) { await history.finish(attempt, error.processOutcome?.RecoveryRequired ? 'RECOVERY_REQUIRED' : 'FAILED',
      { FailureReason: error.message, ProcessOutcome: error.processOutcome ?? null }); throw error; }
  },
  accept: async (state, { projectRoot = null, store = null, signal = undefined, projectMemory = [] } = {}) => {
    if (state.Tasks.some((task) => task.Status !== 'SUCCESS')) return { accepted: false, reason: 'TASKS_INCOMPLETE' };
    const check = async () => {
      const findings = await acceptedEvidenceFindings(state);
      return findings.length ? { accepted: false, reason: 'STALE_OR_CONFLICTING_EVIDENCE', findings } : null;
    };
    const precheck = await check();
    if (!store && precheck) return precheck;
    if (!precheck && !supervisor?.review) return { accepted: true, source: 'DETERMINISTIC_ONLY' };
    if (!store) {
      const decision = await supervisor.review(state, { projectRoot, signal, projectMemory });
      return decision.accepted ? (await check() ?? decision) : decision;
    }
    const history = supervisorExecutions(store.directory());
    const profile = config.profiles.find((entry) => entry.ProfileID === config.supervisor.profileID);
    const attempt = await history.start({ MissionID: state.MissionID, PromptID: state.PromptID,
      Phase: 'FINAL_REVIEW', profile });
    try {
      let decision = precheck ?? await supervisor.review(state, { projectRoot, projectMemory,
        executionID: attempt.ExecutionID, missionID: state.MissionID, signal });
      if (!precheck && decision.accepted) decision = await check() ?? decision;
      await history.finish(attempt, 'SUCCESS', { Review: decision, ReviewBindingSHA256: finalReviewBinding(state, decision) });
      return decision;
    } catch (error) { await history.finish(attempt, error.processOutcome?.RecoveryRequired ? 'RECOVERY_REQUIRED' : 'FAILED',
      { FailureReason: error.message, ProcessOutcome: error.processOutcome ?? null }); throw error; }
  }
});
