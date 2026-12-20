// SPDX-License-Identifier: MIT

import { readFile, link, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { executionPlanSHA } from './mission-estimation.js';
import { inputDigest } from './mission-cli-input.js';
import { appendSynced, renameRetrying, writeSynced } from './mission-durable-io.js';

const terminal=new Set(['SUCCESS','FAILED','PARTIAL']);
const relevant=new Set(['PLAN_REQUEST','WORKER_STARTED','WORKER_STARTUP_COMPLETED','WORKER_FINISHED','TOOL_STARTED','TOOL_COMPLETED',
  'TEST_COMPLETED','COUNCIL_OWNER_PENDING','COUNCIL_OWNER_DECIDED','PROCESS_EXITED','TRANSPORT_DIAGNOSTIC']);
const readOptional=async path=>readFile(path,'utf8').catch(error=>{
  if (error.code==='ENOENT') return null;
  throw error;
});
 const selected=estimate=>estimate?.Alternatives.find(item=>item.Name===estimate.Recommended);

export function executionBudgetBaseline(state,{supervisor,profile,profiles=[],governance,currency,configuredResources}={}) {
  const initial=state.Estimation?.Initial;
  const plan=selected(initial);
  return {
    Version:1,MissionID:state.MissionID,PlanVersion:state.PlanRecovery?.PlanVersion ?? 1,PlanSHA256:executionPlanSHA(state.Tasks),
    OwnerPromptSHA256:state.OriginalPromptSHA256,CreatedAt:state.CreatedAt,
    SupervisorModel:supervisor?.RequestedModel ?? null,SupervisorReasoning:supervisor?.ReasoningEffort ?? null,
    ModelIdentitySource:supervisor?.RequestedModel?'REQUESTED_PROFILE':'UNKNOWN',
    ExecutionMode:profile?.Runtime==='LocalFixture'?'LOCAL':profile?.Runtime?'LIVE':'UNKNOWN',
    BudgetControlMode:governance?.Mode ?? state.BudgetControlMode ?? 'NOT_CONFIGURED',Currency:currency ?? null,
    EstimatedCost:null,EstimatedTokens:null,EstimatedWallTime:plan?.EstimatedMinutes ?? null,
    EstimatedWorkerEffort:initial?.WorkerEffortSP==null?null:{StoryPoints:initial.WorkerEffortSP},
    WorkerTimeProposals:state.Tasks.filter(task=>task.WorkerEstimate).map(task=>{
      const worker=profiles.find(item=>item.ProfileID===task.AssignedProfileID);
      return {TaskID:task.TaskID,TaskType:task.Kind,StoryPoints:task.StoryPoints??null,
        AssignedWorkerProfile:task.AssignedProfileID,ModelID:worker?.ModelID??null,Reasoning:worker?.ReasoningEffort??null,
        ...task.WorkerEstimate};
    }),
    EstimatedWorkerLaunches:state.Tasks.filter(task=>task.Kind!=='integration').length || null,
    RecommendedConcurrency:plan?.Concurrency ?? null,
    EstimatedCPU:null,EstimatedRAM:null,EstimatedDiskIO:null,
    VerificationBudget:initial?.VerificationEffortSP==null?null:{StoryPoints:initial.VerificationEffortSP},
    IntegrationBudget:null,RiskReserve:plan?.RiskReserveMinutes ?? null,
    HardLimits:{Resources:state.ResourceLimits,Host:configuredResources ?? null,
      InternalSpendUSD:governance?.InternalMonetaryEnforcement?governance.LimitUSD:null},
    EstimateConfidence:initial?.Uncertainty ?? 'LOW_CONFIDENCE',
    Assumptions:['Missing measurements remain unknown. Story points express relative effort.',
      'Actual Worker launch counts include retries. Financial admission and resource limits are evaluated independently.'],
    EvidenceReferences:['mission.json','supervisor-executions.jsonl','output.jsonl','BUDGET_ACTUALS.jsonl',
      ...new Set(Object.values(state.Estimation?.Reference ?? {}).flatMap(row=>row?.Sources ?? []))]
  };
}

const optionalNumber=value=>Number.isFinite(value)?value:null;
const msOf=attempt=>optionalNumber(attempt.DurationMs);
const totalIfComplete=values=>values.length && values.every(v=>v!=null)?values.reduce((sum,v)=>sum+v,0):null;
const delta=(actual,planned)=>Number.isFinite(actual) && Number.isFinite(planned)?actual-planned:null;
function moneyDelta(actual,expected) {
  const units=value=>{
    if (typeof value!=='string' || !/^\d+(?:\.\d{1,9})?$/u.test(value)) return null;
    const [whole,fraction='']=value.split('.');
    return BigInt(whole)*1000000000n+BigInt(fraction.padEnd(9,'0'));
  };
  const observed=units(actual),forecast=units(expected);
  if (observed===null || forecast===null) return null;
  const difference=observed-forecast, magnitude=difference<0n?-difference:difference;
  return (difference<0n?'-':'')+magnitude/1000000000n+'.'+String(magnitude%1000000000n).padStart(9,'0');
}

export function executionBudgetAnalysis(state,baseline,usage,events) {
  const attempts=state.Tasks.filter(task=>task.Kind!=='integration').flatMap(task=>task.Attempts ?? []);
  const integration=state.Tasks.find(task=>task.Kind==='integration');
  const cost=usage?.BudgetPolicy;
  const calls=usage?.Calls.filter(row=>row.ResourceType==='API_REQUEST' ||
    row.Route==='SUBSCRIPTION_ROUTE' && row.ResourceType==='WORKER_RUN' ||
    row.Route!=='METERED_API_ROUTE' && row.ResourceType==='WORKER_RUN') ?? [];
  const observed=calls.filter(row=>row.State==='SETTLED' || row.State==='UNKNOWN');
  const tokens=totalIfComplete(observed.map(row=>row.InputTokens==null || row.OutputTokens==null?null:row.InputTokens+row.OutputTokens));
  const subscriptions=calls.some(row=>row.Route==='SUBSCRIPTION_ROUTE');
  const confirmed=(!cost?.PricingIncomplete && !subscriptions)?cost?.ConfirmedUSD ?? null:null;
  const actual={
    DurationMs:state.ResourceOutcome?.DurationMs ?? null,
    WorkerActiveMs:totalIfComplete(attempts.map(msOf)),
    Launches:state.ResourceUsage?.WorkerLaunches ?? null,
    Retries:state.ResourceOutcome?.Retries ?? null,
    PeakConcurrency:state.ResourceUsage?.PeakConcurrency ?? null,
    MeteredRequests:usage ? observed.filter(row=>row.ResourceType==='API_REQUEST').length : null,
    SubscriptionExecutions:usage ? observed.filter(row=>row.Route==='SUBSCRIPTION_ROUTE').length : null,
    ModelCalls:usage && !subscriptions ? observed.length : null,Tokens:tokens,ConfirmedCostUSD:confirmed,
    ConfirmedCostPartialUSD:cost?.ConfirmedUSD ?? null,EstimatedCostUSD:cost?.EstimatedUSD ?? null,
    ToolCalls:events?.filter(row=>row.EventType==='TOOL_STARTED').length ?? null,
    TestsPassed:events?.filter(row=>row.EventType==='TEST_COMPLETED' && (row.ExitCode ?? row.Payload?.exitCode)===0).length ?? null,
    IntegrationMs:integration?.StartedAt && integration.FinishedAt?
      optionalNumber(Date.parse(integration.FinishedAt)-Date.parse(integration.StartedAt)):null,
    CPU:null,RAM:null,DiskIO:null,IdleMs:null,ExternalWaitMs:null
  };
  const plannedMs=baseline.EstimatedWallTime?.P50==null?null:baseline.EstimatedWallTime.P50*60000;
  return {Actual:actual,WorkerTimeComparisons:state.Tasks.filter(task=>task.Kind!=='integration').flatMap(task=>
    (task.Attempts??[]).map(attempt=>{
      const before=baseline.WorkerTimeProposals?.find(proposal=>proposal.TaskID===task.TaskID);
      const planned=before?.EstimatedDurationSeconds??null;
      const observed=Number.isFinite(attempt.DurationMs)?attempt.DurationMs/1000:null;
      return {TaskID:task.TaskID,ExecutionID:attempt.ExecutionID,Profile:task.AssignedProfileID,
        Reasoning:attempt.ReasoningEffort??null,EstimatedSeconds:planned,ActualSeconds:observed,
        DeltaSeconds:delta(observed,planned),FailureReason:attempt.FailureReason??null};
    })),Variance:{
    DurationMs:delta(actual.DurationMs,plannedMs),
    WorkerEffortMs:delta(actual.WorkerActiveMs,baseline.EstimatedWorkerEffort?.ExpectedMs),
    Launches:delta(actual.Launches,baseline.EstimatedWorkerLaunches),
    Tokens:delta(tokens,baseline.EstimatedTokens?.Expected ?? baseline.EstimatedTokens),
    CostUSD:moneyDelta(confirmed,baseline.EstimatedCost?.ExpectedUSD),
    IntegrationMs:delta(actual.IntegrationMs,baseline.IntegrationBudget?.ExpectedMs),
    ForecastWithinRange:actual.DurationMs!=null && baseline.EstimatedWallTime ?
      actual.DurationMs>=plannedMs && actual.DurationMs<=baseline.EstimatedWallTime.P80*60000:null
  }, Outcome:state.Status,RequirementCoverage:integration?.ProductOutcome?.Checks ?? null,
  FailureAttribution:[...new Set([state.FailureReason,...state.Tasks.map(task=>task.FailureReason)].filter(Boolean))]};
}

function fact(MissionID,source,key,Timestamp,Value) {
  return {EventID:inputDigest(JSON.stringify([MissionID,source,key])),MissionID,Source:source,Timestamp,
    Provenance:source,Value};
}

function measurements(state,usage,events) {
  const timeline=(events ?? []).filter(row=>relevant.has(row.EventType)).map(row=>
    fact(state.MissionID,'EVENT_JOURNAL',row.Sequence,row.Timestamp,
      {EventType:row.EventType,TaskID:row.TaskID,ExecutionID:row.ExecutionID,
        ExitCode:row.ExitCode ?? row.Payload?.exitCode ?? null,Sequence:row.Sequence}));
  const ledger=(usage?.Calls ?? []).map(row=>
    fact(state.MissionID,'BUDGET_LEDGER',[row.RequestID,row.State],row.At ?? state.UpdatedAt,row));
  const resource=state.ResourceUsage ? [fact(state.MissionID,'MISSION_STATE',
    ['resource',state.ResourceUsage.WorkerLaunches,state.ResourceUsage.PeakConcurrency],state.UpdatedAt,state.ResourceUsage)] : [];
  const outcome=state.ResourceOutcome ? [fact(state.MissionID,'MISSION_STATE',['outcome',state.Status,state.FinishedAt],
    state.FinishedAt,state.ResourceOutcome)] : [];
  return [...timeline,...ledger,...resource,...outcome];
}

async function appendUnique(path,rows) {
  const prior=await readOptional(path);
  if (prior && !prior.endsWith('\n')) throw Error('Incomplete mission budget projection');
  const seen=new Set((prior ?? '').split('\n').filter(Boolean).map(line=>JSON.parse(line).EventID));
  const fresh=rows.filter(row=>{
    if (seen.has(row.EventID)) return false;
    seen.add(row.EventID);
    return true;
  });
  if (!fresh.length && prior===null) await writeSynced(path,'','wx');
  if (fresh.length) await appendSynced(path,fresh.map(row=>JSON.stringify(row)+'\n').join(''));
}

async function publish(path,text,exclusive) {
  const temporary=path+'.'+randomUUID()+'.tmp';
  await writeSynced(temporary,text,'wx');
  try {
    if (exclusive) {
      try { await link(temporary,path); } catch (error) { if (error.code!=='EEXIST') throw error; }
    } else await renameRetrying(temporary,path);
  } finally {
    await unlink(temporary).catch(error=>{if (error.code!=='ENOENT') throw error;});
  }
}

const printable=value=>value==null?'UNKNOWN':typeof value==='object'?JSON.stringify(value):String(value);

export function budgetAnalysisMarkdown(baseline,analysis,calibration=null) {
  return ['## Mission Budget & Execution Analysis','',
    'Initial plan SHA-256: '+baseline.PlanSHA256,
    'Budget control: '+baseline.BudgetControlMode,
    'Initial resource limits: '+printable(baseline.HardLimits.Resources),
    'Estimated wall time (minutes): '+printable(baseline.EstimatedWallTime),
    'Workers forecast: '+printable(baseline.EstimatedWorkerLaunches),
    'Actual: '+printable(analysis.Actual),
    'Variance: '+printable(analysis.Variance),
    'Worker time plan vs actual: '+printable(analysis.WorkerTimeComparisons),
    'Outcome: '+analysis.Outcome,
    'Verified product checks: '+printable(analysis.RequirementCoverage),
    'Recorded failure reasons: '+(analysis.FailureAttribution.join(', ') || 'none recorded'),
    'Calibration: '+printable(calibration),
    'Evidence: MISSION_BUDGET.json, BUDGET_ACTUALS.jsonl, BUDGET_REVISIONS.jsonl, output.jsonl.',''].join('\n');
}

export function missionBudgetArtifacts() {
  const chains=new Map();
  return (directory,state,context)=>{
    const previous=chains.get(directory) ?? Promise.resolve();
    const current=previous.catch(()=>{}).then(async ()=>{
      const baselinePath=join(directory,'MISSION_BUDGET.json');
      let baseline=await readOptional(baselinePath);
      if (!baseline) {
        await publish(baselinePath,JSON.stringify(executionBudgetBaseline(state,context),null,2)+'\n',true);
        baseline=await readFile(baselinePath,'utf8');
      }
      baseline=JSON.parse(baseline);
      if (baseline.MissionID!==state.MissionID || baseline.Version!==1) throw Error('Mission budget baseline identity mismatch');
      const {usage,events}=context;
      await appendUnique(join(directory,'BUDGET_ACTUALS.jsonl'),measurements(state,usage,events));
      const revisions=state.Estimation?.Revisions ?? [];
      const timeRevision=state.WorkerExecutionPolicy && state.InterruptedDispatchRecovery ?
        [fact(state.MissionID,'OWNER_TIME_POLICY',state.InterruptedDispatchRecovery.ExecutionID,
          state.InterruptedDispatchRecovery.ObservedAt,{PlanVersion:baseline.PlanVersion,PlanSHA256:baseline.PlanSHA256,
            Policy:state.WorkerExecutionPolicy,Evidence:['events.jsonl','mission.json']})] : [];
      await appendUnique(join(directory,'BUDGET_REVISIONS.jsonl'),[...timeRevision,...revisions.map((item,index)=>
        fact(state.MissionID,'SUPERVISOR_ESTIMATION',index+2,item.At,{PlanVersion:index+2,PlanSHA256:item.PlanSHA256 ?? baseline.PlanSHA256,
          SupervisorModel:baseline.SupervisorModel,Reason:item.Reason,Forecast:item,Evidence:['mission.json','BUDGET_ACTUALS.jsonl']}))]);
      if (terminal.has(state.Status)) {
        const analysis=executionBudgetAnalysis(state,baseline,usage,events);
        const calibration=await context.calibrate?.(state,baseline);
        await publish(join(directory,'BUDGET_ANALYSIS.json'),JSON.stringify({...analysis,Calibration:calibration ?? null},null,2)+'\n',false);
        await publish(join(directory,'MISSION_EXECUTION_REPORT.md'),
          '# Mission execution report\n\nMission: '+state.MissionID+'\n\n'+budgetAnalysisMarkdown(baseline,analysis,calibration),false);
      }
      return baseline;
    });
    chains.set(directory,current);
    return current.finally(()=>{if(chains.get(directory)===current) chains.delete(directory);});
  };
}

export async function recordedBudgetView(directory, missionID) {
  const read = name => readOptional(join(directory,name));
  const baseline = await read('MISSION_BUDGET.json');
  if (!baseline) return null;
  const [revisions,analysis] = await Promise.all([read('BUDGET_REVISIONS.jsonl'),read('BUDGET_ANALYSIS.json')]);
  const plan = JSON.parse(baseline);
  if (plan.MissionID !== missionID) return null;
  const changes = (revisions ?? '').split(/\r?\n/u).filter(Boolean).map(line=>JSON.parse(line)).filter(row=>row.MissionID===missionID);
  const actual = analysis ? JSON.parse(analysis).Actual : null;
  return {PlanVersion:plan.PlanVersion, EstimatedLaunches:plan.EstimatedWorkerLaunches, EstimatedTokens:plan.EstimatedTokens,
    EstimatedCost:plan.EstimatedCost, Confidence:plan.EstimateConfidence, Revisions:changes.length,
    LatestRevision:changes.at(-1)?.Source, ActualTokens:actual?.Tokens, ConfirmedCostUSD:actual?.ConfirmedCostUSD,
    Source:'MISSION_BUDGET.json · BUDGET_REVISIONS.jsonl · BUDGET_ANALYSIS.json'};
}
