// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { recordedIdentity, executionIdentities } from './screenplay-identity.js';

const sha = text => createHash('sha256').update(text).digest('hex');
const validHash = text => typeof text==='string' && /^[0-9a-f]{64}$/u.test(text);
const notFound = error => ['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code);

export async function codexTurnModel(thread,attempt,sessions=join(process.env.CODEX_HOME || join(homedir(),'.codex'),'sessions')) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(thread)) return null;
  const start=Date.parse(attempt.StartedAt), end=Date.parse(attempt.FinishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end<start) return null;
  const files=[];
  for (const offset of [-1,0,1]) {
    const day=new Date(start+offset*86400000).toISOString().slice(0,10);
    const dir=join(sessions,...day.split('-'));
    const entries=await readdir(dir,{withFileTypes:true}).catch(error=>{if(notFound(error)) return []; throw error;});
    files.push(...entries.filter(e=>e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('-'+thread+'.jsonl')).map(e=>join(dir,e.name)));
  }
  if (files.length!==1) return null;
  const stream=createReadStream(files[0],{encoding:'utf8'});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  const records=[];
  try {
    for await (const line of lines) {
      if (!/"type"\s*:\s*"(session_meta|turn_context)"/u.test(line)) continue;
      const row=JSON.parse(line);
      if (row.type==='session_meta' || row.type==='turn_context' && Date.parse(row.timestamp)>=start && Date.parse(row.timestamp)<=end)
        records.push({type:row.type,timestamp:row.timestamp,payload:{id:row.payload?.id,model_provider:row.payload?.model_provider,
          model:row.payload?.model,turn_id:row.payload?.turn_id}});
    }
  } catch { return null; }
  finally { lines.close();stream.destroy(); }
  const meta=records.filter(r=>r.type==='session_meta');
  const turns=records.filter(r=>r.type==='turn_context');
  if (meta.length!==1 || meta[0].payload?.id!==thread || meta[0].payload.model_provider!==attempt.Provider || turns.length!==1) return null;
  const model=recordedIdentity({RuntimeModel:turns[0].payload?.model}).RuntimeModel;
  return model ? {model,thread,turn:turns[0].payload.turn_id} : null;
}

export async function planSupervisor(recovery,source,events,projectID,readTurn=codexTurnModel) {
  if (!recovery || source?.MissionID!==recovery.SourceMissionID || source.ProjectID!==projectID ||
      !validHash(recovery.PlanSHA256) || !validHash(recovery.ResponseSHA256) || !validHash(recovery.OwnerPromptSHA256) ||
      source.OriginalPromptSHA256!==recovery.OwnerPromptSHA256 || !Number.isSafeInteger(recovery.PlanVersion)) return null;
  const attempts=(source.SupervisorExecutions ?? []).filter(a=>a.ExecutionID===recovery.SourceExecutionID &&
    a.MissionID===source.MissionID && a.Role==='SUPERVISOR' && a.Phase==='DECOMPOSITION' && a.Status==='SUCCESS');
  if (attempts.length!==1) return null;
  const attempt=attempts[0];
  const journal=events.filter(e=>e.MissionID===source.MissionID && e.ExecutionID===attempt.ExecutionID && e.AgentID==='SUPERVISOR');
  const replies=journal.filter(e=>e.EventType==='FINAL_RESPONSE' && e.Provenance==='stdout');
  if (replies.length!==1 || typeof replies[0].Payload!=='string' || sha(replies[0].Payload)!==recovery.ResponseSHA256) return null;
  const threads=journal.filter(e=>e.Provenance==='stdout' && e.Payload?.type==='thread.started');
  const turn=threads.length===1 ? await readTurn(threads[0].Payload.thread_id,attempt).catch(()=>null) : null;
  const identity=recordedIdentity(attempt);
  const observations=executionIdentities(source.MissionID);
  for (const event of journal) observations.receive(event);
  const seen=observations.describe({ExecutionID:attempt.ExecutionID,Identity:identity});
  return {Role:'SUPERVISOR',Phase:'DECOMPOSITION',Status:'PLAN OBSERVED',ExecutionID:attempt.ExecutionID,
    SourceMissionID:source.MissionID,SourceAttempt:attempt.Attempt,PlanVersion:recovery.PlanVersion,PlanSHA256:recovery.PlanSHA256,
    ResponseSHA256:recovery.ResponseSHA256,Source:'supervisor-executions.jsonl + output.jsonl',ThreadID:turn?.thread,TurnID:turn?.turn,
    Identity:{...identity,RequestedModel:seen.requested,Provider:seen.provider,
      RuntimeModel:seen.effective ?? turn?.model ?? null,ModelSource:seen.modelSource ?? (turn?'Codex turn_context':null),ProfileID:identity.ProfileID ?? (threads.length===1?recordedIdentity(threads[0]).ProfileID:null),
      Runtime:turn?'CodexCLI':identity.Runtime,EffectiveReasoning:seen.effectiveEffort,Tokens:seen.tokens}};
}

export function boundPlanSupervisor(recovery,agent) {
  return recovery && agent?.Role==='SUPERVISOR' && agent.Phase==='DECOMPOSITION' && agent.Identity &&
    typeof agent.ExecutionID==='string' && agent.ExecutionID===recovery?.SourceExecutionID && agent.SourceMissionID===recovery.SourceMissionID &&
    validHash(recovery.PlanSHA256) && agent.PlanSHA256===recovery.PlanSHA256 && agent.PlanVersion===recovery.PlanVersion &&
    validHash(recovery.ResponseSHA256) && agent.ResponseSHA256===recovery.ResponseSHA256 ? agent : null;
}
