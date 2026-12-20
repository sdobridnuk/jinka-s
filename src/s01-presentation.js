// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { budgetAnalysisMarkdown,executionBudgetAnalysis } from './mission-execution-budget.js';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join, resolve } from 'node:path';
import { conferenceView } from './screenplay-conference.js';
import { executionIdentities } from './screenplay-identity.js';
import { sceneDuration } from './showcase-director.js';
import { recoverS01Plan } from './s01-recovered-plan.js';
import { boundPlanSupervisor } from './screenplay-plan-provenance.js';
import { recordingFor, playRecording } from './showcase-replay.js';
import { scenarioByID } from './showcase-catalog.js';
import { observeMission } from './mission-observer.js';
import { confirmCouncilApproval, councilApproval, pendingCouncil } from './council-approval-view.js';
import { compareRequirements, walkthroughScenes, walkthroughSnapshot, writeWalkthroughReport } from './s01-walkthrough.js';

export async function presentS01({client,config,path,options,story,input,signal,cancel,complete,submit,resumed=false}) {
  const snapshot=await walkthroughSnapshot(client,config,path,story,resumed);
  const archive=options.source==='replay';
  const recordedStory=archive?scenarioByID('S01'):null;
  const record=archive?await recordingFor(recordedStory,{project:null}):null;
  const binding={ScenarioID:story.ScenarioID,Source:options.source,Resumed:resumed,ProjectID:record?.ProjectID??story.ProjectID,MissionID:record?.MissionID??null};
  const identities=executionIdentities(binding.MissionID);
  const entry=['Jinka '+snapshot.health.BuildIdentity.ProductVersion,snapshot.project.DisplayName,
    'Controller connected · PID '+snapshot.health.PID,'Pool · '+(snapshot.agents.length-1)+' selected Worker profiles'];
  const sections=['Models and roles','Budget and authorization','Mission and agent activity','Integration and evidence'];
  const tour={index:0,title:walkthroughScenes[0],lines:entry,notes:sections,scope:'LIVE configuration · read-only',paused:false};
  if (archive) {
    tour.planSupervisor=boundPlanSupervisor(record.Result.PlanRecovery,record.Result.PlanSupervisor ?? record.Result.PlanRecovery?.SupervisorInvocation);
  } else if (snapshot.candidate?.RecoveredPlanSHA256) {
    const recovered=await recoverS01Plan(resolve(dirname(path),config.runtime.missions),story).catch(()=>null);
    if (recovered?.PlanSHA256===snapshot.candidate.RecoveredPlanSHA256) tour.planSupervisor=recovered.SupervisorInvocation;
  }
  const observed=[];
  const hold=async()=>{
    let remaining=sceneDuration[options.pace], previous=Date.now();
    while(remaining>0) {
      await delay(Math.min(remaining,150),undefined,{signal});
      const now=Date.now();
      if(!tour.paused) remaining-=now-previous;
      previous=now;
    }
  };
  const page=async(index,scope,lines,notes=[])=>{
    Object.assign(tour,{index,title:walkthroughScenes[index],scope,lines,notes});
    await hold();
  };
  const observe=async(receive,onConnection)=>{
    const budget=snapshot.budget;
    const liveScope=resumed?'LIVE RESUMED · configuration':'LIVE configuration · read-only';
    await page(0,liveScope,entry,sections);
    await page(1,liveScope,snapshot.agents.map(a=>a.Role+'  '+a.Provider+'/'+a.Model+' · '+(a.Reasoning??'unknown')+' · eligible'),
      ['Requested profile values','Source: Controller ai_team','Effective model and reasoning require execution metadata.',
        ...(snapshot.L2ReferenceRoute ? [
          'L2 reference: '+snapshot.L2ReferenceRoute.ModelID+' · requested variant '+snapshot.L2ReferenceRoute.RequestedVariant,
          'Controller roles: '+snapshot.L2ReferenceRoute.RoleEligibility.join(', ')] : [])]);
    await page(2,liveScope,[...(snapshot.route ? [snapshot.route.BudgetPolicy.Mode+' · '+snapshot.route.BudgetPolicy.Notice,
      ...(snapshot.route.BudgetPolicy.Mode==='EXTERNAL' ? ['Budget: EXTERNAL','Internal spending cap: NOT ENFORCED',
        'Actual cost: '+(!snapshot.route.BudgetPolicy.PricingIncomplete && snapshot.route.BudgetPolicy.ConfirmedUSD!=null ?
          'USD '+snapshot.route.BudgetPolicy.ConfirmedUSD:'UNKNOWN')] : ['Monetary limit (USD): '+(snapshot.route.LimitUSD ?? 'not enforced')])] : ['Direct API cap: USD '+snapshot.policy.maxCostUsd]),
      'Direct API requests allowed: '+(snapshot.route?.MaxRequests ?? snapshot.policy.maxRequests),
      ...(snapshot.route ? ['Provider confirmed (USD): '+(snapshot.route.BudgetPolicy.ConfirmedUSD ?? 'unknown'),
        'Tariff estimate (USD): '+(snapshot.route.BudgetPolicy.EstimatedUSD ?? 'unknown'),
        'Reserved (USD): '+snapshot.route.BudgetPolicy.ReservedUSD] :
        ['Ledger currency: '+(budget.Currency ?? 'unknown'),'Direct API requests: '+budget.Requests]),
      'Remaining Worker runs: '+(snapshot.route?.RemainingWorkerRuns ?? budget.RemainingWorkerRuns),'Concurrent Workers: '+snapshot.project.MaxWorkers],
      ['Authority: '+budget.SecurityDomain,'Ledger policy version '+budget.PolicyVersion,'Subscription price and quota: unknown','Council spend cap: '+(snapshot.candidate?.Council.OwnerUnlimitedModels?.length ? 'UNLIMITED (owner approved)' :
        config.council.spendLimit ?? 'not configured'),
      'Project integration policy: '+snapshot.project.IntegrationPolicy]);
    await page(3,liveScope,[input.OriginalPrompt],archive?['Rehearsal: this LIVE request will not be submitted.',
      'Following execution scenes replay a prior S01 LOCAL mission.']:[resumed?'HISTORICAL · unchanged original request for this continuation.':'The Controller will receive this exact owner request.']);
    if(!archive) {
      signal.throwIfAborted();
      const current = await walkthroughSnapshot(client,config,path,story,resumed);
      if (current.candidate?.Council.Blocked) throw new Error(current.candidate.Council.Blocked);
      if (!current.candidate || !current.AutomaticIntegration) throw new Error('S01 LIVE requires approved automatic integration on its isolated candidate branch');
      signal.throwIfAborted();
      tour.notes=[resumed?'Resuming the same mission from accepted Architecture evidence.':current.candidate?.RecoveredPlanSHA256?'Publishing verified historical Astra planning for this mission.':'Request sent to the Controller. Waiting for the Supervisor plan.'];
      const created=await submit();
      if(created.MissionID!==current.candidate.MissionID || created.ProjectID!==story.ProjectID)throw new Error('Mission binding mismatch');
      binding.MissionID=created.MissionID;
    }
    const identityLog=archive?identities:executionIdentities(binding.MissionID);
    const scope=archive?'REPLAY · recorded S01 LOCAL':resumed?'LIVE RESUMED · current Controller mission':'LIVE · current Controller mission';
    const plan=async state=>{
      await page(4,scope,(state.Tasks??[]).map(t=>t.TaskID+' · '+(t.Title??t.Kind)+' · needs '+(t.Dependencies?.join(', ')||'none')),
        [archive?'Recorded deterministic LOCAL plan.':state.PlanRecovery ? 'HISTORICAL Astra planning · '+state.PlanRecovery.SourceMissionID+' · recovered v'+state.PlanRecovery.PlanVersion+' · PATCH correction' : 'Supervisor plan from mission_status.',
        archive?'Recorded source request: '+recordedStory.MissionPrompt:'Project: '+story.ProjectID]);
      if (!archive && snapshot.candidate) {
        if (resumed) {
          const {council,agents} = await reviewCouncil();
          await page(5,scope,['HISTORICAL COUNCIL ACCEPTED',...council.Synthesis.split('\n')],agents);
          councilShown=true;
          return;
        }
        await page(5,scope,[state.PlanRecovery?'Council reviewing the recovered plan before Workers':'Council scheduled after Worker verification',...snapshot.candidate.Council.Models],['Waiting for real Council results.']);
        return;
      }
      await page(5,liveScope,['COUNCIL NOT INVOKED','Participants: none','Proposals and decisions: none'],
        [snapshot.Council.Reason,'Project Council records: '+snapshot.Council.Records,'Source: ai_team, council_list and project configuration.']);
    };
    let planned=false, working=false, integrated=false, councilShown=false;
    const reviewCouncil=async () => {
      const councilID=snapshot.candidate.Council.CouncilID;
      const council=await client.request('council_result',{councilID});
      if (council.CouncilID!==councilID || council.MissionID!==binding.MissionID ||
          council.ProjectID!==binding.ProjectID || council.Rehearsal) throw new Error('Council evidence scope mismatch');
      const agents=council.Participants.map(member => {
        const opinion=council.Round1.find(row=>row.ParticipantID===member.ID);
        return member.Role+' '+member.ID+' · '+(opinion?.EffectiveModel ?? 'UNKNOWN')+
          ' · requested reasoning '+(opinion?.ReasoningEffort ?? 'UNKNOWN');
      });
      Object.assign(snapshot.Council,{Status:council.Status,Reason:council.Decision,Participants:agents,
        CouncilID:councilID,Synthesis:council.Synthesis});
      return {council,agents};
    };
    const update=async frame=>{
      if(frame.state.MissionID!==binding.MissionID || frame.state.ProjectID!==binding.ProjectID)throw new Error('Observed mission scope changed');
      if(!archive && frame.state.OriginalPromptSHA256 !== input.SHA256) throw new Error('Controller original prompt digest mismatch');
      for(const event of frame.events) {
        observed.push(event);
        identityLog.receive(event);
      }
      receive(frame);
      if(!planned && frame.state.Tasks?.length) { planned=true; await plan(record?.Result??frame.state); }
      if (!archive && snapshot.candidate) {
        const councilID = pendingCouncil(observed, binding.MissionID);
        if (councilID) {
          const result = await reviewCouncil().catch(() => null);
          const original = { ...frame.state, OriginalPrompt: input.OriginalPrompt };
          tour.approval = councilApproval(original, result?.council, councilID);
          if (tour.approval) {
            councilShown = true;
            tour.index = 5;
            tour.title = 'Council Approval';
            tour.scope = 'LIVE · OWNER DECISION REQUIRED';
            receive({ ...frame, events: [] });
            return;
          }
        }
        delete tour.approval;
      }
      if(!working && (frame.events.some(e=>e.EventType==='WORKER_STARTED') || frame.state.Tasks.some(t=>t.ExecutionID&&t.Kind!=='integration'))) {
        working=true;
        await page(6,scope,[],['Agent identities and activity follow the observed execution.']);
      }
      const integration=frame.state.Tasks.find(t=>t.Kind==='integration');
      if(!integrated && integration && ['RUNNING','INTEGRATION','SUCCESS','FAILED','BLOCKED'].includes(integration.Status)){
        integrated=true;
        if (!archive && snapshot.candidate) {
          await reviewCouncil();
          delete tour.approval;
        }
        await page(7,scope,[integration.Title??'Integration','Observed status: '+integration.Status,
          'Dependencies: '+(integration.Dependencies??[]).join(', ')],['Terminal outcome follows mission_status.']);
      } else if(integration && tour.index===7) {
        tour.lines=[integration.Title??'Integration','Observed status: '+integration.Status,'Dependencies: '+(integration.Dependencies??[]).join(', ')];
      }
    };
    const state=archive?await playRecording(record,{...options,after:0},signal,update):
      await observeMission({rpc:client.request,missionID:binding.MissionID,projectID:story.ProjectID,after:0,signal,
        emit:()=>{},frame:update,connection:onConnection,includeLedger:true});
    if(!planned) await plan(state);
    if(!working) await page(6,scope,['No Worker execution observed.']);
    if(!integrated) await page(7,scope,['Integration: '+(state.Tasks.find(t=>t.Kind==='integration')?.Status??'not observed')]);
    const rows=compareRequirements({...state,ReplayVerified:archive},observed);
    await page(8,scope,rows.map(r=>r.requirement+' · '+r.verdict+(r.evidence==='—'?'':' · '+(r.evidence.length>25?r.evidence.slice(0,16)+'…':r.evidence))),[
      'Verdicts refer to the observed source.', 'A green integration alone does not verify CRUD.',
      'Expected, actual and evidence are in the report.',...rows.filter(r=>r.evidence!=='—').map(r=>r.requirement+': '+r.actual)]);
    if(!archive) {
      delete tour.approval;
      if (councilShown) await reviewCouncil();
      snapshot.budget=await client.request('budget_status');
    }
    const destination=resolve(dirname(path),dirname(config.controller.metadata),'walkthrough-reports');
    let budgetAnalysis=null;
    if (!archive && state.ResourceLimits) {
      const directory=join(resolve(dirname(path),config.runtime.missions),binding.MissionID);
      const raw=await readFile(join(directory,'MISSION_BUDGET.json'),'utf8').catch(error=>{
        if (error.code==='ENOENT') return null;
        throw error;
      });
      if (raw) {
        const baseline=JSON.parse(raw);
        if (baseline.MissionID!==binding.MissionID) throw Error('Mission budget scope mismatch');
        const usage=await client.request('budget_usage',{missionID:binding.MissionID});
        budgetAnalysis=budgetAnalysisMarkdown(baseline,executionBudgetAnalysis(state,baseline,usage,observed));
      }
    }
    const report=await writeWalkthroughReport({directory:destination,story,snapshot,binding,state,events:observed,rows,
      sourcePrompt:recordedStory?.MissionPrompt??input.OriginalPrompt,
      journal:archive?'SHA256 '+record.Provenance.OutputJournalSHA256:join(resolve(dirname(path),config.runtime.missions),binding.MissionID,'output.jsonl'),
      identities:identityLog,budgetAnalysis});
    Object.assign(tour,{index:9,title:walkthroughScenes[9],scope,
      lines:['Observed source: '+binding.Source,'Observed mission status: '+state.Status,
        'Integration: '+(state.Tasks.find(t=>t.Kind==='integration')?.Status??'not observed'),
        'Worker tasks complete: '+state.Tasks.filter(t=>t.Kind!=='integration' && t.Status==='SUCCESS').length+' / '+state.Tasks.filter(t=>t.Kind!=='integration').length,
        'Test completions: '+observed.filter(e=>e.EventType==='TEST_COMPLETED').length,
        'Mission outcome: '+(archive?'NOT RUN':state.ProductOutcome?.Status ?? 'NOT VERIFIED')],
      notes:['MISSION_EXECUTION_REPORT.md',report, 'Esc closes the presentation.']});
    return {...state,Report:report};
  };
  const decide = archive ? null : (model, decision) => confirmCouncilApproval({
    result: councilID => client.request('council_result', { councilID }),
    decide: (councilID, decision, rationale) => client.request('council_decide', { councilID, decision, rationale })
  }, model, decision, 'ScreenPlay');
  return conferenceView({app:{projects:{current:()=>snapshot.project}},decide,config,options,binding,tour,observe,signal,
    exitSignal:cancel.signal,cancelRead:()=>cancel.abort(),complete});
}
