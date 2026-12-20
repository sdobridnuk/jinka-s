// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { missionLock } from './mission-lock.js';
import { appendSynced } from './mission-durable-io.js';
import { reputationScore, activeEvaluations, pointsFor, taskFit } from './reputation-rules.js';
import { profileDisabled } from './model-execution-policy.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(readFileSync(new URL('../'+file,import.meta.url),'utf8'));
const optionalRead = file => {
  try { return readFileSync(new URL('../' + file, import.meta.url)); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
const snapshotDigest = '6b48fce4984cb11eea59d0c6f3a9139de47e14e7658b233ba7267237bf3334af';
const bytes = optionalRead('config/frozen-model-snapshot-2026-11-21.json');
if (bytes && hash(bytes)!==snapshotDigest) throw new Error('EXTERNAL_BASELINE_CHECKSUM_MISMATCH');
const snapshot = bytes ? JSON.parse(bytes) : { Rows: [], SnapshotID: null, BaselineVersion: null };
for (const row of snapshot.Rows) Object.freeze(row);
Object.freeze(snapshot.Rows);
export const frozenSnapshot = Object.freeze({ID:snapshot.SnapshotID,SHA256:bytes ? snapshotDigest : null,Version:snapshot.BaselineVersion});
export const defaultRules = json('config/model-reputation-rules.json');
Object.freeze(defaultRules.Weights);
Object.freeze(defaultRules);

const realBenchmark = 'docs/benchmarks/REAL_BENCHMARK_002/';
const metrics = JSON.parse(optionalRead(realBenchmark+'METRICS.json') ?? 'null');
const flashProof = JSON.parse(optionalRead(realBenchmark+'DEEPSEEK_1017_EVIDENCE.json') ?? 'null');
const fitClass = Object.freeze({T2:['bugfix','L1'],T4:['planning','L2'],T5:['tool-use','L1']});
const identity = profile => [profile.Provider,profile.ModelID,profile.ReasoningEffort ?? profile.ReasoningMode];
const evidenceID = event => JSON.stringify([event.ProfileID,event.MissionID,event.TaskID,event.AttemptID]);
const round = n => Math.round(n*100)/100;

function benchmarkEvidence(profile) {
  const rows = metrics?.phase==='REAL_EXECUTION' ? metrics.tasks.filter(row =>
    row.ProfileID===profile.ProfileID && row.Runtime===profile.Runtime && row.RequestedModelID===profile.ModelID &&
    row.EffectiveReasoningEffort===identity(profile)[2] && (row.ServedModelID ?? row.ResolvedModelID)===profile.ModelID &&
    ['RUNTIME_CONFIRMED','PROVIDER_CONFIRMED'].includes(row.ModelIdentityConfidence) &&
    row.TaskSuccess===true && row.ArtifactValid===true && row.EnvelopeValid===true && row.ExitCode===0 && row.FixturesUnchanged===true &&
    row.GradeDetails?.success===true && fitClass[row.TaskID]) : [];
  const scored = rows.map(row=>({ProfileID:profile.ProfileID,MissionID:metrics.benchmark,TaskID:row.TaskID,AttemptID:row.ThreadID ??
    row.StartedAt,Attempt:Number.isSafeInteger(row.RetryCount)&&row.RetryCount>=0 ? row.RetryCount+1 : 2,Outcome:'PASS',Verified:true,Timestamp:row.StartedAt,
    Kind:fitClass[row.TaskID][0],Difficulty:fitClass[row.TaskID][1],TaskKey:row.TaskID,DurationMs:row.DurationMs,Tools:row.ToolNames,
    Evidence:[realBenchmark+'METRICS.json#'+row.ProfileID+'/'+row.TaskID]}));
  if (flashProof && profile.ProfileID==='DEEPSEEK_V41_FLASH_1017_HIGH' && profile.Runtime==='OpenCodeCLI' &&
      profile.Provider===flashProof.ProviderID && profile.ModelID===flashProof.SelectorModelID &&
      identity(profile)[2]===flashProof.RuntimeVariant && flashProof.IdentityConfidence==='RUNTIME_CONFIRMED' &&
      flashProof.StrictT2Pass===true && flashProof.ProcessExitCode===0 && flashProof.FinalJsonContract===true) {
    scored.push({ProfileID:profile.ProfileID,MissionID:flashProof.Mission,TaskID:'T2',AttemptID:flashProof.SessionID,
      Attempt:1,Outcome:'PASS',Verified:true,Timestamp:flashProof.ObservedAt,Kind:'bugfix',Difficulty:'L1',TaskKey:'T2',
      Tools:flashProof.NativeTools,DurationMs:flashProof.DurationMs,Evidence:[realBenchmark+'DEEPSEEK_1017_EVIDENCE.json']});
  }
  return scored;
}

const externalRows = profile => {
  const [provider,model,effort] = identity(profile);
  return snapshot.Rows.filter(row=>effort && row.Provider===provider && row.ModelID===model && row.ReasoningEffort===effort);
};
const baseline = rows => rows.find(row=>row.Benchmark===snapshot.BaselineBenchmark && row.Version===snapshot.BaselineVersion)?.NormalizedScore ?? null;

export function modelReputation(directory, rules=defaultRules) {
  if (!rules.Version || !Number.isFinite(rules.MaxAdjustment) || rules.MaxAdjustment<0 || rules.MaxAdjustment>20 ||
      !Number.isFinite(rules.L1BonusCap) || rules.L1BonusCap<0 || !Number.isInteger(rules.ConfidenceSamples) || rules.ConfidenceSamples<1 ||
      Object.entries(defaultRules.Weights).some(([key,value])=>!Number.isFinite(rules.Weights?.[key]) ||
        Math.sign(value)*rules.Weights[key]<0)) throw new Error('MODEL_REPUTATION_INVALID_RULES');
  rules=structuredClone(rules);
  Object.freeze(rules.Weights);
  Object.freeze(rules);
  const file = directory && join(directory,'model-reputation.jsonl');
  let pending = Promise.resolve();
  const log = () => {
    if (!file) return [];
    let raw;
    try { raw=readFileSync(file,'utf8'); } catch(error) { if(error.code==='ENOENT') return []; throw error; }
    if (raw && !raw.endsWith('\n')) throw new Error('MODEL_REPUTATION_INCOMPLETE_JOURNAL');
    let previous = null;
    return raw.split('\n').filter(Boolean).map(line=>{
      const {ID,...record}=JSON.parse(line);
      if (record.PreviousID!==previous || hash(JSON.stringify(record))!==ID) throw new Error('MODEL_REPUTATION_INVALID_JOURNAL');
      previous=ID;
      return {...record,ID};
    });
  };
  const profileRows = (profile,history) => [
    ...benchmarkEvidence(profile).map(row=>({...row,ID:hash(evidenceID(row))})),
    ...history.filter(row=>row.ProfileID===profile.ProfileID && JSON.stringify(row.Identity)===JSON.stringify(identity(profile)))
  ];
  function report(profiles,query={}) {
    const history=log();
    const reports=profiles.filter(profile=>!profileDisabled(profile)).map(profile=>{
      const matching=externalRows(profile), rows=profileRows(profile,history);
      const [Provider,ModelID,ReasoningEffort]=identity(profile);
      return {ProfileID:profile.ProfileID,Provider,ModelID,ReasoningEffort,Tier:profile.Tier,
        ...reputationScore(baseline(matching),rows,rules), ExternalMeasurements:matching,
        TaskFitScore:taskFit(profile,rows,query),
        ByDifficulty:Object.fromEntries(['L1','L2','L3'].map(tier=>[tier,reputationScore(null,
          activeEvaluations(rows).filter(row=>row.Difficulty===tier).map(row=>({...row,Corrects:undefined})),rules)])),
        ...(query.history ? {History:rows.map((row,index)=>{
          const previous=rows.slice(0,index);
          const policy=row.Rules??defaultRules;
          const before=reputationScore(baseline(matching),previous,policy).InternalAdjustedScore;
          const after=reputationScore(baseline(matching),[...previous,row],policy).InternalAdjustedScore;
          return {...row,EventType:row.Corrects?'CORRECTION':'EVALUATION',PreviousScore:row.Rules?row.PreviousScore:before,NewScore:row.Rules?row.NewScore:after,
            DeltaPoints:row.Rules?row.DeltaPoints:before===null||after===null?null:round(after-before),Points:row.Points??pointsFor(row,policy),
            EvaluationRulesVersion:policy.Version};
        })} : {})};
    });
    return reports;
  }
  const record = (profile,event) => {
    const next=pending.then(async()=>{
      if (!file || profileDisabled(profile) || event.Verified!==true || !['PASS','FAIL'].includes(event.Outcome) ||
          !event.MissionID || !event.TaskID || !event.AttemptID || !Number.isInteger(event.Attempt) ||
          event.Attempt<1 || !event.Evidence?.length) throw new Error('MODEL_REPUTATION_UNVERIFIED_OUTCOME');
      await mkdir(dirname(file),{recursive:true});
      const unlock=await missionLock(directory,'.model-reputation-owner').acquire();
      try {
        const history=log(), rows=profileRows(profile,history);
        if (history.some(row=>row.EvaluationRulesVersion===rules.Version && JSON.stringify(row.Rules)!==JSON.stringify(rules)))
          throw new Error('MODEL_REPUTATION_RULES_VERSION_CONFLICT');
        const data={...event,ProfileID:profile.ProfileID,Identity:identity(profile)};
        const prior=activeEvaluations(rows).find(row=>evidenceID(row)===evidenceID(data));
        if (event.Corrects && prior?.ID!==event.Corrects) throw new Error('MODEL_REPUTATION_STALE_CORRECTION');
        if (prior && !event.Corrects) return prior;
        const external=baseline(externalRows(profile));
        const previous=reputationScore(external,rows,rules).InternalAdjustedScore;
        const body={...data, Timestamp:new Date().toISOString(),EventType:event.Corrects?'CORRECTION':'EVALUATION',
          PreviousID:history.at(-1)?.ID ?? null,Rules:rules,EvaluationRulesVersion:rules.Version,
          PreviousScore:previous,Points:pointsFor(data,rules)};
        const current=reputationScore(external,[...rows,body],rules).InternalAdjustedScore;
        body.NewScore=current;
        body.DeltaPoints=previous===null||current===null?null:round(current-previous);
        const saved={...body,ID:hash(JSON.stringify(body))};
        await appendSynced(file,JSON.stringify(saved)+'\n');
        return saved;
      } finally { await unlock(); }
    });
    pending=next.catch(()=>{});
    return next;
  };
  return Object.freeze({report,record,snapshot:frozenSnapshot,rules});
}
