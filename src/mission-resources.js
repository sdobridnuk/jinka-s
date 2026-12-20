// SPDX-License-Identifier: MIT

import { workerCapacity } from './mission-scheduler.js';
import { estimateScheduleDuration } from './mission-estimation.js';

export const missionResourceDefaults=Object.freeze({
  MissionMaxWallTimeMinutes:99, WorkerLaunchLimit:99, MaxConcurrentWorkers:4, RetryLimit:2
});
const ceilings={MissionMaxWallTimeMinutes:1440,WorkerLaunchLimit:10000,MaxConcurrentWorkers:16,
  RetryLimit:99,TaskTimeoutMs:86400000};

export function missionResourceLimits(project, override, config, startedAt) {
  const definition={...missionResourceDefaults,...project.ResourceLimits,...override};
  for (const [key,value] of Object.entries(definition)) {
    if (!Object.hasOwn(ceilings,key) || !Number.isSafeInteger(value) ||
        value<(key==='RetryLimit'?0:1) || value>ceilings[key]) throw Error('Invalid mission resource limit: '+key);
  }
  const TaskTimeoutMs=Math.min(definition.TaskTimeoutMs ?? Infinity,config.mission?.taskTimeoutMs ?? 120000);
  const EffectiveConcurrentWorkers=Math.min(definition.MaxConcurrentWorkers,project.MaxWorkers ?? Infinity,
    config.multiMission?.MissionMaxWorkers ?? Infinity,workerCapacity(config).slots);
  return {...definition,TaskTimeoutMs,EffectiveConcurrentWorkers,SubmittedAt:startedAt,
    DeadlineAt:new Date(Date.parse(startedAt)+definition.MissionMaxWallTimeMinutes*60000).toISOString()};
}

export function validateWorkerEstimate(estimate) {
  if (estimate == null) return null;
  const seconds = ['EstimatedDurationSeconds','ProposedWorkerDeadlineSeconds','ExpectedToolTimeSeconds',
    'VerificationTimeSeconds','RiskReserveSeconds'];
  if (typeof estimate !== 'object' || seconds.some(key=>!Number.isSafeInteger(estimate[key]) ||
      estimate[key]<0 || estimate[key]>86400) || estimate.EstimatedDurationSeconds<1 ||
      estimate.ProposedWorkerDeadlineSeconds<estimate.EstimatedDurationSeconds+estimate.RiskReserveSeconds ||
      estimate.ExpectedToolTimeSeconds+estimate.VerificationTimeSeconds>estimate.EstimatedDurationSeconds ||
      estimate.DurationP90Seconds!=null)
    throw new Error('Invalid worker deadline estimate or unsupported statistical P90');
  return {...Object.fromEntries(seconds.map(key=>[key,estimate[key]])),DurationP90Seconds:null,
    EstimateConfidence:'LOW_CONFIDENCE',EstimateSource:'SUPERVISOR_HEURISTIC'};
}

export function validateWorkerPlanDeadlines(tasks,limits,at=Date.now()) {
  if (!limits) return;
  if (!tasks.some(task=>task.WorkerEstimate)) return;
  const workers=tasks.filter(task=>task.Kind!=='integration');
  const slots=Math.max(1,limits.EffectiveConcurrentWorkers??limits.MaxConcurrentWorkers??1);
  const durations=new Map(tasks.map(task=>[task.TaskID,task.WorkerEstimate?.ProposedWorkerDeadlineSeconds??0]));
  const projected=estimateScheduleDuration(tasks,slots,id=>durations.get(id));
  if (workers.length>limits.WorkerLaunchLimit || projected===null || projected*1000>Date.parse(limits.DeadlineAt)-at)
    throw new Error('PLAN_NOT_FEASIBLE: worker deadlines exceed the mission resource envelope');
}

export function workerExecutionDeadline(state,task,live=false,at=Date.now()) {
  const explicit=state.WorkerExecutionPolicy?.WorkerMaxWallTimeMs;
  const planned=task.WorkerEstimate?.ProposedWorkerDeadlineSeconds;
  if (!live && !explicit && !planned) return state.ResourceLimits?.TaskTimeoutMs;
  const configured=explicit ?? (planned ? planned*1000 : 600000);
  const remaining=Date.parse(state.ResourceLimits?.DeadlineAt)-at;
  return Math.max(1,Math.floor(Number.isFinite(remaining) ? Math.min(configured,remaining) : configured));
}

export function resourceTimeSignal(limits, now=Date.now()) {
  if (!limits?.DeadlineAt) return null;
  const remaining=Date.parse(limits.DeadlineAt)-now;
  const controller=new AbortController();
  const expire=()=>controller.abort(Error('TIME_LIMIT_REACHED'));
  if (remaining<=0) expire();
  else AbortSignal.timeout(remaining).addEventListener('abort',expire,{once:true});
  return controller.signal;
}

export function runningResourceBlock(state, now=Date.now()) {
  if (!state.ResourceLimits) return null;
  if (now>=Date.parse(state.ResourceLimits.DeadlineAt)) return 'TIME_LIMIT_REACHED';
  if ((state.ResourceUsage?.WorkerLaunches ?? 0)>=state.ResourceLimits.WorkerLaunchLimit) return 'WORKER_LAUNCH_LIMIT_REACHED';
  return null;
}

export const retryExhausted=(state,task)=>state.ResourceLimits &&
  Object.hasOwn(state.ResourceUsage?.TaskLaunches ?? {},task.TaskID) &&
  state.ResourceUsage.TaskLaunches[task.TaskID]>state.ResourceLimits.RetryLimit;
