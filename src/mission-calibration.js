// SPDX-License-Identifier: MIT

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const middle=values=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
const group=(state,budget)=>JSON.stringify({
  Model:budget.SupervisorModel,Reasoning:budget.SupervisorReasoning,
  Tasks:state.Tasks.map(t=>[t.Kind,t.AssignedProfileID,t.StoryPoints ?? null,t.ReasoningEffort ?? null]).sort(),
  Resources:[state.ResourceLimits.MaxConcurrentWorkers,state.ResourceLimits.WorkerLaunchLimit,
    state.ResourceLimits.MissionMaxWallTimeMinutes,state.ResourceLimits.TaskTimeoutMs]
});
const liveVerified=(state,budget,verified)=>budget.ExecutionMode==='LIVE' && state.ResourceLimits &&
  state.Status==='SUCCESS' && state.Tasks.some(task=>task.VerifiedEvidence?.SHA256 && verified.has(task.ExecutionID));

export async function calibrateMissionForecast(directory,current,baseline,verifiedExecutions) {
  if (baseline.ExecutionMode!=='LIVE') return {Status:'NOT_ELIGIBLE',Samples:0};
  const target=group(current,baseline);
  const folders=await readdir(directory,{withFileTypes:true});
  const samples=(await Promise.all(folders.filter(entry=>entry.isDirectory() && entry.name!==current.MissionID)
    .slice(-120).map(async entry=>{
      try {
        const sub=join(directory,entry.name);
        const [state,budget]=await Promise.all(['mission.json','MISSION_BUDGET.json'].map(async file=>
          JSON.parse(await readFile(join(sub,file),'utf8'))));
        if (state.ProjectID!==current.ProjectID || !liveVerified(state,budget,verifiedExecutions(entry.name)) ||
            group(state,budget)!==target) return null;
        const elapsed=state.ResourceOutcome?.DurationMs;
        const forecast=budget.EstimatedWallTime?.P50, upper=budget.EstimatedWallTime?.P80;
        if (![elapsed,forecast,upper].every(Number.isFinite)) return null;
        return {MissionID:state.MissionID,DeltaMs:elapsed-forecast*60000,ExceededUpper:elapsed>upper*60000,
          LaunchDelta:Number.isInteger(budget.EstimatedWorkerLaunches)?state.ResourceOutcome.WorkerLaunches-budget.EstimatedWorkerLaunches:null};
      } catch { return null; }
    }))).filter(Boolean);
  if (samples.length<3) return {Status:'LOW_CONFIDENCE',Samples:samples.length};
  const launchErrors=samples.map(item=>item.LaunchDelta).filter(value=>value!==null);
  const typicalError=middle(samples.map(sample=>sample.DeltaMs));
  return {Status:'ADVISORY',Method:'S01-independent median observed variance/v1',Samples:samples.length,
    DurationMedianErrorMs:typicalError,UpperBoundMisses:samples.filter(s=>s.ExceededUpper).length,
    LaunchMedianError:launchErrors.length>=3?middle(launchErrors):null,
    Recommendation:typicalError>0?'Inspect underestimated dependency, review and integration time in comparable missions.':
      'Retain the current history range until further comparable missions are measured.',
    EvidenceReferences:samples.map(s=>s.MissionID+'/MISSION_BUDGET.json'),AppliedToModelWeights:false};
}
