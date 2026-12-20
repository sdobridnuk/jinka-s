// SPDX-License-Identifier: MIT
import { join } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { digestOf, sha256 } from '../agent-commitment.js';
import { independentTestDispatch } from '../goal-independent-test.js';
import { independentReceipt } from '../independent-assessment.js';
import { verifyGoalTestReceipt } from '../goal-test-evidence.js';
import { verifyGoalReviewReceipt } from '../goal-review-evidence.js';
import { verifyMissionWorkerSource } from '../mission-worker-source.js';
import { verifyAssessmentSource } from '../mission-worker-checkpoint.js';
import { missionBudgetLedger } from '../mission-budget-ledger.js';
import { writeSynced } from '../mission-durable-io.js';
import { startWindowsJob } from '../windows-job.js';

const check = ok => { if (!ok) throw Error('WINDOWS_ASSESSMENT_UNVERIFIED'); };
const commands = [{command:'node',args:['--test']}];

export function windowsEvidence(state) {
  const directory = join(state,'assessment-receipts');
  async function read(kind,id) {
    check(['TEST','REVIEW'].includes(kind) && /^[a-f0-9]{64}$/.test(id));
    const receipt = JSON.parse(await readFile(join(directory,id+'.json'),'utf8'));
    const {SHA256,...body} = receipt;
    check(SHA256 === id && sha256(JSON.stringify(body)) === id && receipt.Provenance === 'INDEPENDENT_EXECUTOR' &&
      receipt.Status === 'INDEPENDENT_'+kind+'_PASS');
    return receipt;
  }
  return {read, async save(receipt) {
    await mkdir(directory,{recursive:true});
    await writeSynced(join(directory,receipt.SHA256+'.json'),JSON.stringify(receipt),'wx');
    return receipt.SHA256;
  }, async test(request) {
    return verifyGoalTestReceipt(await read('TEST',request.proof.ReceiptSHA256),request);
  }, async review(request) {
    const receipt = await read('REVIEW',request.proof.ReceiptSHA256);
    if (!verifyGoalReviewReceipt(receipt,request)) return false;
    for (const hash of receipt.TestReceipts) {
      const test = await read('TEST',hash);
      check(test.GoalID === receipt.GoalID && test.PlanSHA256 === receipt.PlanSHA256 &&
        test.CommitSHA === receipt.CommitSHA && digestOf(test.Worker) === digestOf(receipt.Worker) &&
        test.Run.ExecutorID !== receipt.ReviewerID && test.Run.InvocationID !== receipt.Run.InvocationID);
    }
    return true;
  }};
}

export function windowsTestLedger(state) {
  return missionBudgetLedger(join(state,'independent-test.jsonl'),{BudgetID:'windows-independent-test',
    maxRequests:0,maxWorkerRuns:1,maxInputTokens:0,maxOutputTokens:0,maxCostUsd:0,
    maxOutputTokensPerRequest:1,inputTokensPerByteCeiling:1});
}

export function windowsIndependentTest({state,route,currentRoute,currentGoal,projects,workerLedger,evidence}) {
  const enrollment = route.IndependentTest;
  const ledger = windowsTestLedger(state);
  const applies = goal => goal.Stage === 'VERIFYING' && enrollment?.GoalID === goal.GoalID &&
    enrollment.RegistrationSHA256 === goal.RegistrationSHA256 && enrollment.ExpiresAt > Date.now();
  const dispatch = independentTestDispatch({ledger,workerLedger,readReceipt:id => evidence.read('TEST',id),
    async authorize(scope) {
      await currentRoute();
      check(enrollment.ScopeSHA256 === digestOf(scope) && scope.CommandsSHA256 === digestOf(commands) &&
        /^[a-f0-9]{64}$/.test(enrollment.SourceSHA256) && enrollment.ExpiresAt <= Date.parse(route.ExpiresAt));
      return enrollment;
    },
    async run({scope,grant,lease,signal}) {
      await currentRoute();
      const directory = join(state,'windows-slots',grant.SourceSHA256,'staged');
      const manifest = await verifyMissionWorkerSource(directory,{...scope,SourceSHA256:grant.SourceSHA256,BaseSHA:scope.CommitSHA,signal});
      await verifyAssessmentSource({repository:projects.get(scope.ProjectID).RootDirectory,manifest,signal});
      check(grant.ScriptSHA256 === digestOf(commands) && manifest.Files.some(f=>/\.test\.[cm]?js$/.test(f.Path)));
      const workspace = join(directory,'files');
      const env = Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','PATH','PATHEXT'].map(key=>[key,process.env[key]]));
      const job = startWindowsJob(process.env.JINKA_WINDOWS_CODEX,['sandbox','-P',':read-only','--',
        process.execPath,'--test'],AbortSignal.any([signal,AbortSignal.timeout(20000)]),workspace,lease.ExecutionID,
        {env,ownershipDirectory:join(state,'process-ownership')});
      job.on('error',()=>{});
      let output = '';
      const collect = chunk => {output += chunk.toString(); if (output.length > 65536) job.kill();};
      job.stdout.on('data',collect); job.stderr.on('data',collect);
      const result = await job.completed;
      check(result.CleanupVerified && !result.ErrorCode && !result.RecoveryRequired && result.ExitCode === 0 &&
        result.TerminationReason === 'PROCESS_EXITED' && output.length <= 65536 && /(?:#|ℹ) pass [1-9]\d*/.test(output));
      const goal = await currentGoal(scope.GoalID);
      check(goal.Lease.ExecutionID === lease.ExecutionID);
      return evidence.save(independentReceipt({goal,missionID:scope.MissionID,criterion:scope.CriterionID,
        executor:'INDEPENDENT_LOCAL',execution:{State:'SUCCESS',Empty:true,ExitCode:result.ExitCode,Unit:'windows-job',
          ExecutionID:lease.ExecutionID,InvocationID:job.jobID.replaceAll('-',''),Output:output,ScriptSHA256:grant.ScriptSHA256},
        sourceSHA256:grant.SourceSHA256,commands,completedAt:new Date().toISOString(),provenance:'INDEPENDENT_EXECUTOR'}));
    }});
  return {...dispatch,applies,ledger};
}
