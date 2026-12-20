// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { s01FirstMissionID, s01RequiredRuns } from './s01-planning-contract.js';
import { readAuthority } from './mission-budget-authority.js';
import { missionLedgerAmounts } from './mission-observer.js';

export const walkthroughID = s01FirstMissionID;
export const walkthroughScenes = ['Product Entry','Models / Supervisor / Workers','Budget','Mission Input',
  'Decomposition','Council','Workers / Activity','Integration','Mission vs Result','Execution Report'];
export async function loadWalkthrough() {
  const directory = new URL('../docs/missions/S01_LIVE_V2/', import.meta.url);
  const [team, prompt] = await Promise.all([readFile(new URL('team.json',directory),'utf8'),
    readFile(new URL('MISSION_PROMPT.md',directory),'utf8')]);
  return { ...JSON.parse(team), MissionPrompt:prompt, ScenarioID:walkthroughID };
}
export async function walkthroughSnapshot(client, config, configFile, story, resumed=false) {
  const [health,projects,team,budget,councils] = await Promise.all(['health','project_list','ai_team','budget_status','council_list']
    .map(method=>client.request(method)));
  const project=projects.find(p=>p.ProjectID===story.ProjectID && p.Enabled);
  if (!project || health.InstanceIdentity!==story.ProjectID || !health.WorkerTaskProfiles ||
    project.RootDirectory!==config.projects.find(p=>p.ProjectID===story.ProjectID)?.RootDirectory)
    throw new Error('S01 LIVE Controller or project binding mismatch');
  const authority=await readAuthority(resolve(dirname(configFile),config.controller.authorityPath));
  const digest = path => createHash('sha256').update(resolve(path)).digest('hex');
  const policy = config.controller.budgetLedger;
  const grant=config.controller.CandidateGrant;
  const current = resumed ? await client.request('mission_status',{missionID:grant?.MissionID,projectID:story.ProjectID}) : null;
  if (resumed && (!current || current.MissionID!==grant?.MissionID || current.ProjectID!==story.ProjectID ||
      !['RECOVERY_REQUIRED','RESUMING','RUNNING','REVIEW','INTEGRATION','SUCCESS','FAILED','PARTIAL'].includes(current.Status) || !current.Tasks.some(task=>task.RecoveryAcceptance) ||
      current.PlanRecovery?.PlanSHA256!==grant.RecoveredPlanSHA256))
    throw new Error('S01 is not ready for recorded acceptance recovery continuation');
  const readyToResume = resumed && current.Status === 'RECOVERY_REQUIRED' && !current.Tasks.some(task =>
    task.Status === 'FAILED' || task.Status === 'BLOCKED');
  const requiredRuns = resumed ? readyToResume ? 1+current.Tasks.filter(task=>task.Kind!=='integration' && task.Status!=='SUCCESS').length : 0 :
    s01RequiredRuns(story,grant?.MissionID);
  const route = budget.ProviderRoutePolicy ? await client.request('budget_route_preflight',{missionID:config.controller.CandidateGrant?.MissionID ?? null,
    profileIDs:[story.Supervisor,...Object.values(story.WorkerProfiles)],runs:requiredRuns}) : null;
  const available = route ? route.Allowed : policy.maxCostUsd===0 && policy.maxRequests===0 &&
    config.controller.maxDirectApiRequests===0 && Number.isSafeInteger(budget.RemainingWorkerRuns) && budget.RemainingWorkerRuns>=requiredRuns;
  if (!authority || authority.ControllerPID!==health.PID || authority.InstallationID!==story.ProjectID ||
      authority.BudgetID!==budget.BudgetID || authority.PolicyVersion!==budget.PolicyVersion ||
      authority.ConfigPathHash!==digest(configFile) || authority.LedgerPathHash!==digest(resolve(dirname(configFile),policy.path)) ||
      budget.Authority?.LedgerPathHash!==authority.LedgerPathHash || budget.Controller?.PID!==health.PID ||
      budget.SecurityDomain!=='MANAGED' || budget.RecoveryRequired || budget.PolicyMismatch ||
      (!route && (budget.Budget!=='ACTIVE' || budget.UnknownExposure)) || !available)
    throw new Error('S01 subscription policy, remaining capacity or Controller authority unavailable');
  const agents=Object.entries({Supervisor:story.Supervisor,...story.WorkerProfiles}).map(([role,id])=>{
    const p=role==='Supervisor'?team.primary:team.workers.find(p=>p.ProfileID===id);
    if(!team.supervisorEnabled || p?.ProfileID!==id || !p.Eligible || !p.RoleEligibility.includes(role==='Supervisor'?'SUPERVISOR':'WORKER') ||
        (!route && (p.Runtime!=='CodexCLI' || p.BillingClass!=='cli_subscription' || !policy.SubscriptionProfileIDs?.includes(id))))
      throw new Error('S01 profile unavailable for '+role);
    return {Role:role,ProfileID:id,Provider:p.Provider,Model:p.ModelID,Reasoning:p.ReasoningEffort??null};
  });
  const reference = config.profiles?.find(profile=>profile.ProfileID===story.L2ReferenceProfile);
  const readiness = team.profiles?.find(profile=>profile.ProfileID===story.L2ReferenceProfile);
  const L2ReferenceRoute = reference ? {
    ProfileID:reference.ProfileID, ModelID:reference.ModelID, RequestedVariant:reference.VariantID,
    CatalogVariants:reference.SupportedVariants ?? [], RuntimeVerifiedVariants:reference.RuntimeVerifiedVariants ?? [],
    ProposedTier:reference.ProposedTier, Tier:reference.Tier,
    RoleEligibility:readiness?.RoleEligibility ?? ['NONE'], RoleNote:readiness?.RoleNote ?? null
  } : null;
  let candidate = null;
  if (project.IntegrationPolicy === 'ONE_TIME_CANDIDATE') {
    if (resumed) {
      const previous=await client.request('council_result',{councilID:grant.CouncilID});
      if (previous.Status!=='ACCEPTED' || previous.Rehearsal || previous.MissionID!==grant.MissionID ||
          previous.ProjectID!==story.ProjectID || previous.ReviewPlanSHA256!==grant.RecoveredPlanSHA256 ||
          grant.CandidateBranch!==project.DefaultBranch)
        throw new Error('Historical Council or candidate scope mismatch');
      candidate = {...grant,Council:{CouncilID:grant.CouncilID,
        Models:[...new Set(previous.Records.map(record=>record.EffectiveModel))]}};
    } else candidate = await client.request('candidate_preflight',{projectID:story.ProjectID});
  }
  if(!candidate && (team.councilEnabled || config.council.enabled || config.council.participants.length))
    throw new Error('S01 Council configuration changed; review the authorized Council mode');
  const AutomaticIntegration = Boolean(candidate) || project.IntegrationPolicy === 'verified-auto' && config.mission.autoMerge === true &&
    Boolean(project.DefaultBranch) && !['main','master'].includes(project.DefaultBranch) &&
    config.projects.find(p=>p.ProjectID===story.ProjectID)?.DefaultBranch === project.DefaultBranch;
  return {project,agents,budget,health,policy,route,AutomaticIntegration, candidate, L2ReferenceRoute, Council:{Status:'NOT INVOKED',Reason:'Council disabled in this project configuration.',
    Participants:[],Decisions:[],Records:councils.filter(c=>c.ProjectID===story.ProjectID).length}};
}

export function compareRequirements(state, events) {
  const current=(state?.Tasks??[]).filter(t=>t.Kind!=='integration');
  const checks=events.filter(e=>e.MissionID===state.MissionID && e.EventType==='TEST_COMPLETED' &&
    (e.Provenance==='executor' || (e.Provenance===undefined && state.ReplayVerified===true)) &&
    current.some(t=>t.TaskID===e.TaskID && t.ExecutionID && t.ExecutionID===e.ExecutionID));
  const evidence=checks.filter(e=>Number.isInteger(e.ExitCode??e.Payload?.exitCode));
  const failed=evidence.filter(e=>(e.ExitCode??e.Payload.exitCode)!==0);
  const rows=['Create','Read','Update','Delete','Input validation','Error handling'].map(name=>({
    requirement:name,expected:({Create:'Create a task',Read:'Read the created task',Update:'Persist an edit',Delete:'Remove the task',
      'Input validation':'Reject invalid input','Error handling':'Return the expected error response'})[name],
    actual:'No independent HTTP assertion in this evidence',evidence:'—',verdict:'NOT_VERIFIED'}));
  for (const row of rows) {
    const key=row.requirement.toLowerCase().replaceAll(' ','-');
    const matching=evidence.filter(e=>(e.Test??e.Payload?.command)==='s01-'+key);
    if(!matching.length) continue;
    const negative=matching.some(e=>(e.ExitCode??e.Payload?.exitCode)!==0);
    row.actual=negative?'Named requirement check failed':'Named check passed; HTTP response unverified';
    row.evidence=matching.map(e=>'#'+e.Sequence).join(', ');
    row.verdict=negative?'FAIL':'PARTIAL';
  }
  rows.push({requirement:'Automated tests',expected:'Tests execute on delivered code',actual:evidence.length+' recorded checks, '+failed.length+' failures',
    evidence:evidence.map(e=>'#'+e.Sequence).join(', ')||'—',verdict:failed.length?'FAIL':evidence.length?'PARTIAL':'NOT_VERIFIED'});
  const readme=current.find(t=>t.Status==='SUCCESS' && t.Artifacts?.includes('README.md') && /^[a-f0-9]{64}$/u.test(t.EvidenceSHA256));
  rows.push({requirement:'README',expected:'Delivered README with working instructions',actual:readme?'Worker artifact verified; instructions untested':'No verified README',
    evidence:readme?.EvidenceSHA256??'—',verdict:readme?'PARTIAL':'NOT_VERIFIED'});
  const outcome=state.ProductOutcome;
  if (!state.ReplayVerified && outcome?.Status==='WORKING_SOFTWARE' &&
      /^[a-f0-9]{40}$/u.test(outcome.Commit) &&
      state.Tasks.some(task=>task.Kind==='integration' && task.Status==='SUCCESS' && task.BaseAdvanced)) {
    const verified=['HTTP CRUD','HTTP CRUD','HTTP CRUD','HTTP CRUD','invalid input','not found','Node tests','README present'];
    rows.forEach((row,index)=>{
      if (row.verdict==='FAIL' || !outcome.Checks?.includes(verified[index])) return;
      row.actual=verified[index]+' independently verified in the integration worktree';
      row.evidence=outcome.Commit;
      row.verdict='PASS';
    });
  }
  return rows;
}

export async function writeWalkthroughReport({directory,story,snapshot,binding,state,events,rows,sourcePrompt,journal,identities,budgetAnalysis=null}) {
  const archive=binding.Source==='replay';
  const ledger=archive?null:state.LedgerUSD ?? missionLedgerAmounts(snapshot.budget,binding.MissionID);
  const text = v => String(v??'unknown').replace(/[\r\n|]/gu,' ');
  const tasks=state.Tasks??[], workers=tasks.filter(t=>t.Kind!=='integration');
  const integrate=tasks.find(t=>t.Kind==='integration');
  const dt=Date.parse(state.FinishedAt)-Date.parse(state.StartedAt);
  const lines=['# S01 V2 · Mission execution report','','## 1. Goal','Build and verify a Node.js task-management REST API.',
    '','## 2. Original request',story.MissionPrompt,'Observed source prompt:',sourcePrompt,'','## 3. Plan',
    ...tasks.map(t=>'- '+text(t.TaskID)+' · '+text(t.Title)+' · depends on '+(t.Dependencies?.map(text).join(', ')||'none')),
    '','## 4. Agents','Requested LIVE configuration:',
    ...snapshot.agents.map(a=>'- '+a.Role+' · '+a.Provider+'/'+a.Model+' · '+(a.Reasoning??'unknown')),
    'Observed executions ('+binding.Source+'):',
    ...[...(state.Supervisor??[]),...workers].map(t=>{
      const who=identities.describe(t,[],binding.Source);
      return '- '+text(t.ExecutionID)+' · '+text(t.TaskID??'Supervisor')+' · '+text(who.fixture?'LOCAL FIXTURE':who.effective)+
        ' · effective reasoning '+text(who.fixture?'n/a':who.effectiveEffort)+' · tokens '+text(who.tokens?JSON.stringify(who.tokens):null)+' · billed '+text(who.cost);
    }), 'Current LIVE Council: '+snapshot.Council.Status+' · '+snapshot.Council.Reason,
    ...(snapshot.Council.CouncilID ? ['Council protocol: '+snapshot.Council.CouncilID,
      ...snapshot.Council.Participants.map(agent=>'- '+agent),snapshot.Council.Synthesis ?? ''] : []),
    '','## 5. Timeline','Observed mission: '+text(binding.MissionID),'Observed project: '+text(state.ProjectID),'Execution source: '+binding.Source,
    'Journal: '+journal,'Start: '+text(state.StartedAt),'Finish: '+text(state.FinishedAt),'Duration: '+(Number.isFinite(dt)&&dt>=0?dt+' ms':'unknown'),
    '','## 6. Artifacts',...workers.flatMap(t=>(t.Artifacts??[]).map(a=>'- '+text(a)+' · '+text(t.TaskID)+' · '+text(t.EvidenceSHA256))),
    '','## 7. Checks',...events.filter(e=>e.EventType==='TEST_COMPLETED').map(e=>'- #'+e.Sequence+' · '+text(e.TaskID)+' · '+text(e.Test??e.Payload?.command)+' · exit '+text(e.ExitCode??e.Payload?.exitCode)),
    '','## 8. Mission vs result','| Requirement | Expected | Actual | Evidence | Verdict |','|---|---|---|---|---|',
    ...rows.map(r=>'| '+[r.requirement,r.expected,r.actual,r.evidence,r.verdict].map(text).join(' | ')+' |'),
    '',...(budgetAnalysis ? [budgetAnalysis] : []),'## 9. Limitations',archive?'Rehearsal uses the recorded S01 LOCAL mission. All LIVE engineering requirements remain NOT_VERIFIED.':'Only attempt-bound checks and verified artifacts are reported.',
    'Subscription cost: unknown. Settled direct API cost for this LIVE mission: '+text(ledger?.SpentUSD),
    '','## 10. Result','Observed mission status: '+text(state.Status),'Observed integration status: '+text(integrate?.Status),
    'Mission outcome: '+text(state.ProductOutcome?.Status),'Product commit: '+text(state.ProductOutcome?.Commit),
    'Workers with successful tasks: '+workers.filter(t=>t.Status==='SUCCESS').length+' / '+workers.length,
    'LIVE engineering acceptance: '+(archive?'NOT_RUN':state.Status==='SUCCESS' &&
      state.ProductOutcome?.Status==='WORKING_SOFTWARE' && rows.every(row=>row.verdict==='PASS')?'PASS':'NOT_VERIFIED'), ''];
  await mkdir(directory,{recursive:true});
  const run=await mkdtemp(join(directory,'s01-'));
  const path=join(run,'MISSION_EXECUTION_REPORT.md');
  await writeFile(path,lines.join('\n'),{flag:'wx'});
  return path;
}
