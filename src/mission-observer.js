// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { setTimeout as sleep } from 'node:timers/promises';
import { TERMINAL_STATUSES } from './mission-duration.js';
import { planSupervisor,boundPlanSupervisor,codexTurnModel } from './screenplay-plan-provenance.js';
import { recordedIdentity } from './screenplay-identity.js';
import { basename } from 'node:path';

export const missionResult = state => ({
  MissionID: state.MissionID, ProjectID: state.ProjectID, Status: state.Status,
  ...(state.PlanRecovery ? {PlanRecovery:state.PlanRecovery,PlanSupervisor:boundPlanSupervisor(state.PlanRecovery,state.PlanRecovery.SupervisorInvocation)} : {}),
  ResourceLimits:state.ResourceLimits, PresentationBudget:state.PresentationBudget,
  WorkerExecutionPolicy:state.WorkerExecutionPolicy,
  ResourceUsage:state.ResourceUsage,
  ResourceOutcome:state.ResourceOutcome,
  FailureReason:state.FailureReason,
  Estimation:state.Estimation,
  ProductOutcome: state.Tasks.find(task=>task.Kind==='integration' && task.ProductOutcome)?.ProductOutcome ?? null,
  OriginalPrompt: state.OriginalPrompt ?? state.Wish,
  OriginalPromptSHA256: state.OriginalPromptSHA256 ?? null,
  StartedAt: state.StartedAt ?? state.CreatedAt, FinishedAt: state.FinishedAt,
  Supervisor: (state.SupervisorExecutions ?? []).map(attempt => ({ Phase: attempt.Phase, Status: attempt.Status,
    Source:'supervisor-executions.jsonl',SourceMissionID:state.MissionID,SourceAttempt:attempt.Attempt,ExecutionID: attempt.ExecutionID, Identity: recordedIdentity(attempt) })),
  Tasks: state.Tasks.map(task => {
    const current = task.ExecutionID && (task.Attempts?.length ?
      task.Attempts.find(attempt => attempt.ExecutionID === task.ExecutionID) : task);
    const identity = recordedIdentity({ AssignedProfileID: task.AssignedProfileID, ...current });
    return { Source:current?'Worker attempt in mission_status':null,SourceMissionID:state.MissionID,SourceAttempt:current?.Attempt,TaskID: task.TaskID, Kind: task.Kind, Status: task.Status,
      AssignedRole: task.AssignedRole ?? task.Role ?? task.Kind ?? current?.Role,
      Attempts: (task.Attempts ?? []).map(attempt => ({
        ExecutionID:attempt.ExecutionID, WorkerID:attempt.WorkerID ?? (/^worker-\d+$/iu.test(attempt.AgentID) ? attempt.AgentID : null),
        AssignedRole:attempt.AssignedRole, Attempt:attempt.Attempt, Status:attempt.Status,
        StartedAt:attempt.StartedAt, FinishedAt:attempt.FinishedAt, FailureReason:attempt.FailureReason,
        TerminationReason:attempt.ProcessOutcome?.TerminationReason
      })),
      Summary: task.Summary,
      AcceptedHead: task.VerifiedEvidence?.AcceptedHead,
      CommitmentID: task.Commitment?.CommitmentID,
      CommitmentStatus: task.Commitment?.Status,
      RoleSource: task.AssignedRole || task.Role ? 'Task assignment' : task.Kind ? 'Supervisor plan · task kind' : current?.Role ? 'Execution record' : null,
      ExecutionID: task.ExecutionID, WorkerID: task.WorkerID, Attempt: task.Attempt,
      EvidenceSHA256: task.VerifiedEvidence?.SHA256 ?? null, Verification: task.Verification,
      Identity: identity, Provider: identity.Provider ?? undefined, RequestedModel: identity.RequestedModel ?? undefined,
      WorkerEstimate:task.WorkerEstimate,WorkerDeadlineAt:task.WorkerDeadlineAt,
      Title: task.Title, Acceptance: task.Acceptance, Dependencies: task.Dependencies, StartedAt: task.StartedAt, FinishedAt: task.FinishedAt,
      Artifacts: (task.ResultArtifacts ?? []).filter(path => typeof path === 'string').map(path => basename(path)),
      FailureReason: task.FailureReason, BaseAdvanced: task.BaseAdvanced };
  })
});

export function councilInvocations(calls,missionID) {
  const byParticipant=new Map();
  for (const call of calls) {
    const parts=/^council:(council-[0-9a-f-]{36}):([A-Za-z0-9_-]+):([1-3])$/u.exec(call.ExecutionID);
    if (!parts || call.MissionID!==missionID || call.ResourceType!=='API_REQUEST' || parts[2]!==call.AgentID) continue;
    const key=parts[1]+':'+parts[2];
    const previous=byParticipant.get(key);
    if (previous && previous.Round>Number(parts[3])) continue;
    byParticipant.set(key,{Role:'COUNCIL',ParticipantID:call.AgentID,Round:Number(parts[3]),CouncilID:parts[1],
      Source:'Usage Ledger',SourceMissionID:missionID,ExecutionID:call.ExecutionID,SourceAttempt:call.AttemptID,Status:call.State,
      Identity:recordedIdentity({...call,RequestedReasoningEffort:call.RequestedReasoning,
        ServedModelID:call.State==='SETTLED' && call.EffectiveModel!=='UNKNOWN' ? call.EffectiveModel : null})});
  }
  return [...byParticipant.values()];
}

export function missionLedgerAmounts(status, missionID) {
  if (status?.Currency !== 'USD' || status.RecoveryRequired || status.PolicyMismatch ||
      Object.keys(status.Currencies ?? {}).some(currency => currency !== 'USD')) return null;
  const entry = status.MissionBudgets?.[missionID];
  if (!entry) return null;
  const amount = value => typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value) ? value : null;
  return Object.fromEntries(['LimitUSD','SpentUSD','ReservedUSD','UnknownUSD','RemainingUSD'].map(key => [key, amount(entry[key])]));
}

export async function observeMission({ rpc, missionID, projectID, after = 0, signal, emit, frame, connection, interval = 350, includeLedger = false }) {
  let cursor = after;
  let archivedPlan=null, resolvedPlanKey=null;
  const threads=new Map(),turns=new Map();
  function rememberThreads(events) {
    for (const e of events) if (e.MissionID===missionID && e.Provenance==='stdout' &&
        e.Payload?.type==='thread.started' && e.TaskID && e.ExecutionID) {
      const key=JSON.stringify([e.TaskID,e.ExecutionID]), thread=e.Payload.thread_id;
      if (!threads.has(key)) threads.set(key,thread);
      else if (threads.get(key)!==thread) threads.set(key,null);
    }
  }
  let needPrior=Boolean(after && frame && includeLedger);
  let budgetSnapshot, usageSnapshot, nextBudgetRead = 0;
  while (true) {
    signal.throwIfAborted();
    let state, page;
    try {
      state = await rpc('mission_status', { missionID, projectID });
      if (state.MissionID !== missionID || state.ProjectID !== projectID) throw new Error('Mission scope mismatch');
      page = await rpc('output_replay', { missionID, projectID, after: cursor });
      if (needPrior) {
        const prior=await rpc('output_replay',{missionID,projectID,after:0});
        if (!prior.gap) rememberThreads(prior.events.filter(e=>e.Sequence<=after));
        needPrior=false;
      }
      const ref=state.PlanRecovery;
      if (frame && ref && !boundPlanSupervisor(ref,ref.SupervisorInvocation) && resolvedPlanKey!==JSON.stringify([ref.SourceMissionID,ref.SourceExecutionID,ref.ResponseSHA256,ref.PlanSHA256,ref.PlanVersion]) &&
          ref.OwnerPromptSHA256===state.OriginalPromptSHA256 && ref.SourceMissionID!==missionID &&
          /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u.test(ref.SourceMissionID)) {
        try {
          const scope={missionID:ref.SourceMissionID,projectID};
          const source=await rpc('mission_status',scope);
          if (source.ProjectID===projectID && source.MissionID===ref.SourceMissionID) {
            const historical=await rpc('output_replay',{...scope,after:0});
            if (!historical.gap) archivedPlan=await planSupervisor(ref,source,historical.events,projectID);
          }
        } catch(error) {
          if (error.code!=='ENOENT' && !/ENOENT|does not belong to project/u.test(error.message)) throw error;
        }
        resolvedPlanKey=JSON.stringify([ref.SourceMissionID,ref.SourceExecutionID,ref.ResponseSHA256,ref.PlanSHA256,ref.PlanVersion]);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOENT'].includes(error.code) &&
          !/Controller disconnected|ownership marker is absent/.test(error.message)) throw error;
      emit({ Type: 'RECONNECTING', MissionID: missionID, Cursor: cursor });
      connection?.(false);
      await sleep(interval, undefined, { signal });
      continue;
    }
    connection?.(true);
    if (page.gap) throw new Error('Journal gap after sequence ' + cursor);
    if (page.lastSequence < cursor) throw new Error('Journal cursor exceeds available history');
    const events = [], seen = new Map();
    for (const event of page.events) {
      if (event.MissionID !== missionID || !Number.isSafeInteger(event.Sequence)) throw new Error('Invalid journal binding');
      if (seen.has(event.Sequence)) {
        if (seen.get(event.Sequence) !== JSON.stringify(event)) throw new Error('Conflicting journal sequence ' + event.Sequence);
        continue;
      }
      seen.set(event.Sequence, JSON.stringify(event));
      if (event.Sequence <= cursor) throw new Error('Unexpected journal order');
      if (event.Sequence !== cursor + 1) throw new Error('Journal gap after sequence ' + cursor);
      cursor = event.Sequence;
      events.push(event);
      emit({ Type: 'EVENT', Event: event });
    }
    if (page.lastSequence !== cursor) throw new Error('Incomplete journal page after sequence ' + cursor);
    const result = missionResult(state);
    if (state.PlanRecovery && !result.PlanSupervisor) result.PlanSupervisor=boundPlanSupervisor(state.PlanRecovery,archivedPlan);
    if (frame && includeLedger) {
      rememberThreads(events);
      for (const task of result.Tasks) {
        const key=JSON.stringify([task.TaskID,task.ExecutionID]),thread=threads.get(key);
        if (!thread || task.Identity.RuntimeModel || task.Identity.Provider!=='openai') continue;
        if (!turns.has(key) && task.FinishedAt) turns.set(key,await codexTurnModel(thread,{
          Provider:task.Identity.Provider,StartedAt:task.StartedAt,FinishedAt:task.FinishedAt}).catch(()=>null));
        const turn=turns.get(key);
        if (turn) Object.assign(task.Identity,{RuntimeModel:turn.model,ModelSource:'Codex turn_context',Runtime:'CodexCLI'});
      }
    }
    if (includeLedger) {
      if (TERMINAL_STATUSES.has(state.Status) || Date.now()>=nextBudgetRead) {
        [budgetSnapshot,usageSnapshot]=await Promise.all([
          rpc('budget_status').catch(()=>null),rpc('budget_usage',{missionID}).catch(()=>null)]);
        nextBudgetRead=Date.now()+3000;
      }
      result.BudgetPolicy=budgetSnapshot?.Governance?.[missionID] ?? null;
      if (usageSnapshot?.Calls) {
        const calls=usageSnapshot.Calls.filter(row=>row.State==='SETTLED' &&
          (row.ResourceType==='API_REQUEST' || row.Route==='SUBSCRIPTION_ROUTE'));
        if (frame) result.Council=councilInvocations(usageSnapshot.Calls,missionID);
        result.BudgetActuals={Calls:calls.length,
          Models:[...new Set(calls.map(row=>row.EffectiveModel ?? row.RequestedModel).filter(Boolean))],
          Tokens:calls.length && calls.every(row=>row.InputTokens!=null && row.OutputTokens!=null)?
            calls.reduce((sum,row)=>sum+row.InputTokens+row.OutputTokens,0):null};
      }
      if (TERMINAL_STATUSES.has(state.Status)) result.LedgerUSD=missionLedgerAmounts(budgetSnapshot,missionID);
    }
    await frame?.({ state: result, events, cursor, planning: Boolean(state.SupervisorExecutions?.length || state.Tasks.length) });
    if (TERMINAL_STATUSES.has(state.Status)) {
      emit({ Type: 'RESULT', ...result, Cursor: cursor });
      return result;
    }
    await sleep(interval, undefined, { signal });
  }
}
