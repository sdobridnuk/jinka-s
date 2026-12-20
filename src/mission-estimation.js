// SPDX-License-Identifier: MIT

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { inputDigest } from './mission-cli-input.js';

export const executionPlanSHA=tasks=>inputDigest(JSON.stringify(tasks.map(task=>({
  TaskID:task.TaskID,Title:task.Title,Kind:task.Kind,Description:task.Description,Dependencies:task.Dependencies,
  AssignedProfileID:task.AssignedProfileID,Acceptance:task.Acceptance,StoryPoints:task.StoryPoints,
  ...(task.WorkerEstimate ? {WorkerEstimate:task.WorkerEstimate} : {})
}))));

const sp=new Set([1,2,3,5,8,13,21]);
const risks=new Set(['LOW','MEDIUM','HIGH']);
export const storyPointValue=value=>sp.has(value)?value:null;
export const estimationRisk=value=>risks.has(value)?value:null;
const comparable=task=>JSON.stringify([task.AssignedProfileID,task.Kind,task.StoryPoints]);
const quantile=(ordered,fraction)=>ordered[Math.ceil(ordered.length*fraction)-1];
const minutes=ms=>Math.ceil(ms/60000);
const completed=task=>task.Status==='SUCCESS';

export async function estimateHistory(missions,projectID,tasks,verified) {
  const dirs=await readdir(missions,{withFileTypes:true}).catch(error=>{
    if (error.code==='ENOENT') return [];
    throw error;
  });
  const states=await Promise.all(dirs.filter(dir=>dir.isDirectory()).slice(-120).map(async dir=>{
    try { return JSON.parse(await readFile(join(missions,dir.name,'mission.json'),'utf8')); }
    catch { return null; }
  }));
  const wanted=new Set(tasks.filter(t=>storyPointValue(t.StoryPoints)).map(comparable));
  const samples=new Map();
  for (const state of states.filter(s=>s?.ProjectID===projectID && s.Status==='SUCCESS')) {
    const evidence=verified(state.MissionID);
    for (const task of state.Tasks) {
      const key=comparable(task);
      if (!wanted.has(key) || !completed(task)) continue;
      const historical=task.Kind==='integration' ?
        evidence.size && task.Verification?.Tests && Date.parse(task.FinishedAt)-Date.parse(task.StartedAt) :
        task.VerifiedEvidence?.SHA256 && evidence.has(task.ExecutionID) &&
          task.Attempts?.find(attempt=>attempt.ExecutionID===task.ExecutionID)?.DurationMs;
      if (!(historical>0 && Number.isSafeInteger(historical))) continue;
      if (!samples.has(key)) samples.set(key,[]);
      const proposed=task.WorkerEstimate?.EstimatedDurationSeconds;
      samples.get(key).push({Duration:historical,MissionID:state.MissionID,
        EstimateError:Number.isFinite(proposed)?historical-proposed*1000:null});
    }
  }
  return Object.fromEntries(tasks.map(task=>{
    const rows=samples.get(comparable(task)) ?? [];
    const durations=rows.map(row=>row.Duration).sort((a,b)=>a-b);
    const errors=rows.map(row=>row.EstimateError).filter(Number.isFinite).sort((a,b)=>a-b);
    return [task.TaskID,durations.length>=3?{
      Count:durations.length,P50:quantile(durations,.5),P80:quantile(durations,.8),
      ...(errors.length>=3 ? {MedianEstimateErrorMs:quantile(errors,.5),EstimateSamples:errors.length} : {}),
      Sources:[...new Set(rows.map(row=>row.MissionID+'/mission.json'))]
    }:null];
  }));
}

function criticalPath(tasks, weight) {
  const pending=new Map(tasks.map(task=>[task.TaskID,task])), scores=new Map();
  function visit(id) {
    if (!pending.has(id)) return {Cost:0,Tasks:[]};
    if (scores.has(id)) return scores.get(id);
    const task=pending.get(id);
    const prior=task.Dependencies.map(visit).sort((a,b)=>b.Cost-a.Cost)[0] ?? {Cost:0,Tasks:[]};
    const score={Cost:prior.Cost+weight(id),Tasks:[...prior.Tasks,id]};
    scores.set(id,score);
    return score;
  }
  return tasks.map(task=>visit(task.TaskID)).sort((a,b)=>b.Cost-a.Cost)[0]?.Tasks ?? [];
}

export function estimateScheduleDuration(tasks, slots, weight) {
  const pending=new Map(tasks.map(task=>[task.TaskID,task])), complete=new Map();
  const available=Array(slots).fill(0);
  while (pending.size) {
    const ready=[...pending.values()].filter(t=>t.Dependencies.every(id=>!pending.has(id)));
    const readyAt=task=>Math.max(0,...task.Dependencies.map(id=>complete.get(id) ?? 0));
    const task=ready.sort((a,b)=>readyAt(a)-readyAt(b))[0];
    if (!task) return null;
    const earliest=readyAt(task);
    const slot=available.indexOf(Math.min(...available));
    const finish=Math.max(earliest,available[slot])+weight(task.TaskID);
    available[slot]=finish;
    complete.set(task.TaskID,finish);
    pending.delete(task.TaskID);
  }
  return Math.max(...available);
}

export function missionEstimate(tasks, limits, history, usage={}, at=Date.now()) {
  const remaining=tasks.filter(task=>!completed(task));
  const workers=remaining.filter(task=>task.Kind!=='integration');
  const expectedLaunches=workers.filter(task=>!['CLAIMED','RUNNING','REVIEW'].includes(task.Status)).length;
  const allPoints=tasks.map(task=>storyPointValue(task.StoryPoints));
  const known=remaining.every(task=>history[task.TaskID]?.Count>=3);
  const allProposed=workers.length>0 && workers.every(task=>task.WorkerEstimate);
  const estimates=new Map(workers.map(task=>[task.TaskID,task.WorkerEstimate]));
  const total=allPoints.every(value=>value!==null)?allPoints.reduce((sum,value)=>sum+value,0):null;
  const spFor=group=>{
    const points=group.map(task=>storyPointValue(task.StoryPoints));
    return points.every(value=>value!==null)?points.reduce((sum,value)=>sum+value,0):null;
  };
  const ceiling=Math.max(1,Math.min(limits.EffectiveConcurrentWorkers ?? limits.MaxConcurrentWorkers,workers.length||1));
  const launches=usage.WorkerLaunches ?? 0;
  const timeLeft=Math.max(0,Date.parse(limits.DeadlineAt)-at);
  const path=criticalPath(remaining,id=>known?history[id].P50:1);
  const alternatives=[['MINIMUM',1],['BALANCED',Math.min(2,ceiling)],['ACCELERATED',ceiling]].map(([name,slots])=>{
    const p50=known?estimateScheduleDuration(remaining,slots,id=>history[id].P50):null;
    const p80=known?estimateScheduleDuration(remaining,slots,id=>history[id].P80):null;
    const projected=allProposed?estimateScheduleDuration(workers,slots,id=>Math.max(1000,
      estimates.get(id).EstimatedDurationSeconds*1000+(history[id]?.MedianEstimateErrorMs??0))):null;
    const proposedMax=allProposed?estimateScheduleDuration(workers,slots,id=>estimates.get(id).ProposedWorkerDeadlineSeconds*1000):null;
    return {Name:name,Concurrency:slots,RemainingWorkerLaunches:expectedLaunches,
      EstimatedMinutes:p50===null?null:{P50:minutes(p50),P80:minutes(p80)},CriticalPath:path,
      ...(projected!==null?{SupervisorProjectedWorkerMinutes:minutes(projected),ProposedMaxWorkerMinutes:minutes(proposedMax)}:{}),
      RiskReserveMinutes:p50===null?null:minutes(p80-p50), IntegrationOverheadMinutes:null,
      WorkersPlanned:workers.length,
      CoordinationRisk:slots>2?'HIGHER_PARALLEL_COORDINATION':slots===1?'SERIAL_WAIT':'DEPENDENCY_COORDINATION',
      FitsLaunchLimit:launches+expectedLaunches<=limits.WorkerLaunchLimit,FitsTime:p80===null?(proposedMax===null?null:proposedMax<=timeLeft):p80<=timeLeft};
  });
  const feasible=alternatives.filter(item=>item.FitsLaunchLimit && item.FitsTime!==false);
  const preferred=feasible.find(item=>item.Name==='BALANCED') ?? feasible.at(-1);
  return {
    PlanSHA256:executionPlanSHA(tasks),
    Scope:tasks.map(task=>({TaskID:task.TaskID,Kind:task.Kind,Dependencies:[...task.Dependencies]})),
    StoryPoints:total, Uncertainty:known?'ESTIMATED_FROM_ATTEMPTS':'LOW_CONFIDENCE',
    Complexity:allPoints.every(value=>value!==null)?Math.max(0,...allPoints):null,
    ModelRisk:tasks.some(task=>task.EstimationRisk==='HIGH')?'HIGH':
      tasks.some(task=>task.EstimationRisk==='MEDIUM')?'MEDIUM':
        tasks.every(task=>task.EstimationRisk==='LOW')?'LOW':'UNKNOWN',
    VerificationEffortSP:spFor(tasks.filter(task=>['test','review','integration'].includes(task.Kind))),
    WorkerEffortSP:spFor(tasks.filter(task=>task.Kind!=='integration')),
    WorkerLaunchForecast:launches+expectedLaunches, WorkerLaunchesLeft:Math.max(0,limits.WorkerLaunchLimit-launches),
    RemainingTasks:remaining.length, CriticalPath:path,CriticalPathBasis:known?'COMPARABLE_ATTEMPT_DURATION':'DEPENDENCY_DEPTH',
    Bottleneck:path[0] ?? null, Alternatives:alternatives, Recommended:preferred?.Name ?? null,
    RecommendationReason:preferred?(known?'Fits observed duration range and resource limits':'Balanced within launch capacity; timing unknown'):
      'No alternative fits known resource limits',
    AtRisk:!preferred ? true : known ? false : null, At:new Date(at).toISOString()
  };
}

export function revisedEstimate(state, reason, at=Date.now()) {
  const estimation=state.Estimation;
  if (!estimation || estimation.Revisions.length>=8) return null;
  const previous=estimation.Revisions.at(-1) ?? estimation.Initial;
  const next=missionEstimate(state.Tasks,state.ResourceLimits,estimation.Reference,state.ResourceUsage,at);
  const milestones=state.Tasks.filter(completed).length;
  const step=Math.max(1,Math.ceil(state.Tasks.length/4));
  const failures=state.Tasks.filter(task=>task.Status==='FAILED').length;
  const changed=next.PlanSHA256!==previous.PlanSHA256;
  if (!changed && Math.floor(milestones/step)===Math.floor((state.Tasks.length-previous.RemainingTasks)/step) &&
      failures===(previous.Failures ?? 0) && next.AtRisk===previous.AtRisk) return null;
  return {...next,Reason:changed?'PLAN_SCOPE_CHANGED':reason,Failures:failures};
}

export function resourceOutcome(state) {
  const start=Date.parse(state.ResourceLimits.SubmittedAt);
  const end=Date.parse(state.FinishedAt);
  const usage=state.ResourceUsage;
  const integration=state.Tasks.find(task=>task.Kind==='integration');
  return { DurationMs:Number.isFinite(start)&&Number.isFinite(end)?Math.max(0,end-start):null,
    WorkerLaunches:usage.WorkerLaunches, PeakConcurrency:usage.PeakConcurrency,
    Retries:usage.WorkerLaunches-Object.keys(usage.TaskLaunches).length,
    Tasks:state.Tasks.map(task=>({TaskID:task.TaskID,Kind:task.Kind,ProfileID:task.AssignedProfileID,Status:task.Status})),
    AcceptanceOutcome:state.Status,IntegrationOutcome:integration?.Status ?? null };
}
