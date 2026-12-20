// SPDX-License-Identifier: MIT
import { planSupervisor } from './screenplay-plan-provenance.js';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inputDigest } from './mission-cli-input.js';
import { acceptancePlan } from './mission-executor.js';
import { planTaskContext } from './mission-context.js';
import { checkPlan } from './mission-supervisor.js';
import { verifyS01Plan, s01ThirdMissionID } from './s01-planning-contract.js';

const sourceHash='e9d083416cf06ed06124b47703b8851906313692ba5870fd93457e7bd78d88ac';
const ownerHash='6c61e6e4d59a5434c8fbcd59ad1a805439f3901a5df8a2704486204b2a9ac275';

export function matchesPublishedPlan(state,approved,grant) {
  return state.MissionID===grant.MissionID && state.ProjectID===grant.ProjectID &&
    state.OriginalPromptSHA256===approved.OwnerPromptSHA256 &&
    approved.PlanSHA256===grant.RecoveredPlanSHA256 && state.PlanRecovery?.PlanSHA256===approved.PlanSHA256 &&
    state.Tasks.length===approved.tasks.length && approved.tasks.every((task,index)=>
      Object.entries(task).every(([k,v])=>isDeepStrictEqual(state.Tasks[index][k],v)));
}

export async function recoverS01Plan(missions,story) {
  const dir=join(missions,s01ThirdMissionID);
  const rows=async file=>(await readFile(join(dir,file),'utf8')).trim().split(/\r?\n/u).map(line=>JSON.parse(line));
  const [state,output,history]=await Promise.all([readFile(join(dir,'mission.json'),'utf8').then(JSON.parse),
    rows('output.jsonl'),rows('supervisor-executions.jsonl')]);
  assert.equal(state.MissionID,s01ThirdMissionID);
  assert.equal(state.ProjectID,story.ProjectID);
  assert.equal(state.OriginalPrompt,story.MissionPrompt);
  assert.equal(state.OriginalPromptSHA256,ownerHash);
  assert.equal(inputDigest(story.MissionPrompt),ownerHash);
  const replies=output.filter(r=>r.MissionID===state.MissionID && r.EventType==='FINAL_RESPONSE' &&
    r.AgentID==='SUPERVISOR' && r.Provenance==='stdout' && inputDigest(r.Payload)===sourceHash);
  assert.equal(replies.length,1,'Historical Astra answer must be present exactly once');
  const reply=replies[0];
  const plans=history.filter(r=>r.ExecutionID===reply.ExecutionID && r.MissionID===state.MissionID &&
    r.Phase==='DECOMPOSITION' && r.Status==='SUCCESS' && r.RequestedModel==='gpt-6-astra');
  assert.equal(plans.length,1,'Accepted historical decomposition is required');
  const tasks=JSON.parse(reply.Payload).tasks;
  assert.equal(tasks.length,5);
  for (const t of tasks) {
    const prior=plans[0].PlanArtifact.tasks.find(p=>p.TaskID===t.TaskID);
    const published=state.Tasks.find(p=>p.TaskID===t.TaskID);
    for (const key of Object.keys(t)) {
      if (key==='AssignedProfileID' && t.Kind==='integration' && t[key]===null) continue;
      assert.deepEqual(prior[key],t[key]); assert.deepEqual(published[key],t[key]);
    }
    Object.assign(t,planTaskContext(t,story.MissionPrompt),{AssignedProfileID:prior.AssignedProfileID});
  }
  const architecture=tasks.find(t=>t.TaskID==='architecture');
  const ChangeRecord=[];
  function change(object,key,path,before,after) {
    const previous=object[key];
    assert.equal(previous.split(before).length,2,'Expected unique original text at '+path);
    object[key]=previous.replace(before,after);
    ChangeRecord.push({Path:path,Before:previous,After:object[key],Requirement:'S01 PATCH partial update; src/s01-functional-check.js'});
  }
  change(architecture,'Description','architecture.Description','PUT /tasks/:id','PATCH /tasks/:id');
  change(architecture,'Description','architecture.Description','title обязателен при создании и замене','title обязателен при создании; PATCH сохраняет пропущенные поля; переданный title');
  const argv=architecture.Acceptance.tests[0].args;
  change(argv,1,'architecture.Acceptance.tests[0].args[1]','PUT /tasks/:id','PATCH /tasks/:id');
  for (const task of tasks) {
    const checks=acceptancePlan(task.Acceptance,{contract:true}).commands;
    for (const [i,check] of checks.entries()) task.Acceptance.tests[i].EvidenceID=check.EvidenceID;
  }
  assert.equal(tasks.flatMap(t=>t.Acceptance.tests).length,9);
  checkPlan(tasks,{maxTasks:5,maxDepth:3,contract:true});
  verifyS01Plan(tasks,story.WorkerProfiles,x=>acceptancePlan(x,{contract:true}));
  const provenance={PlanVersion:2,SourceMissionID:state.MissionID,SourceExecutionID:reply.ExecutionID,
    ResponseSHA256:sourceHash,OwnerPromptSHA256:ownerHash,ChangeRecord,PlanSHA256:inputDigest(JSON.stringify(tasks))};
  const SupervisorInvocation=await planSupervisor(provenance,{...state,SupervisorExecutions:plans},output,story.ProjectID);
  return {...provenance,SupervisorInvocation,tasks};
}
