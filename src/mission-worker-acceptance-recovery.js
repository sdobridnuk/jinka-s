// SPDX-License-Identifier: MIT
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { writeSynced, renameRetrying } from './mission-durable-io.js';
import { verifyEvidenceManifest, digestOf } from './agent-commitment.js';
import { commitmentAcceptance, worktreeHead } from './mission-commitments.js';
import { acceptancePlan } from './mission-executor.js';
import { insideWorktree, latestSnapshot, readExecutionJournal, readOperationJournal, trustedTestResults, worktreeState } from './mission-evidence.js';
import { completeInterruptedCommit, exactCommitTransition, gitIndexDigest, reconcileGitOperations } from './mission-git-operations.js';
import { missionOutputStore } from './mission-output.js';

const exec = promisify(execFile);
const requireFact = (condition, message) => { if (!condition) throw new Error('WORKER_ACCEPTANCE_RECOVERY: ' + message); };
const sameFiles = (a,b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export async function recoverWorkerAcceptance({ store, state, task, operationID, candidate, reviewer, fault }) {
  const { MissionID, ProjectID } = state;
  const { TaskID, Attempt, ExecutionID, GitWorktree, Commitment } = task;
  const directory = store.directory();
  await candidate.check(MissionID);
  await candidate.tree(MissionID, TaskID, GitWorktree, true);
  const recoveryID = 'acceptance-' + digestOf([MissionID, ProjectID, TaskID, Attempt, ExecutionID, operationID]);
  if (task.RecoveryAcceptance?.RecoveryID === recoveryID) return task.RecoveryAcceptance;
  requireFact(task.Status === 'FAILED' && task.GitRecoveryRequired && ExecutionID &&
    state.Status === 'RECOVERY_REQUIRED' && task.Attempts?.at(-1)?.ExecutionID === ExecutionID &&
    Commitment?.MissionID === MissionID && Commitment.Scope.ProjectID === ProjectID &&
    Commitment.Scope.Worktree === GitWorktree && Commitment.Attempt === Attempt, 'scope or execution changed');

  const opJournal = await readOperationJournal(directory);
  const op = opJournal.Operations[operationID];
  requireFact(!opJournal.Findings.length && /^git:[a-f0-9-]{36}$/u.test(operationID) &&
    op?.OperationType === 'GIT_COMMIT' && ['UNCERTAIN','STARTED','SUCCEEDED'].includes(op.State) &&
    op.MissionID === MissionID && op.TaskID === TaskID && op.ExecutionID === ExecutionID && op.Attempt === Attempt &&
    op.WorktreePath === GitWorktree && op.GitRef === 'refs/heads/' + task.GitBranch &&
    op.BeforeSHA === Commitment.BaseCommit, 'Git operation does not bind to the original commit');
  const matched = Object.values(opJournal.Operations).filter(row => row.MissionID === MissionID &&
    row.TaskID === TaskID && row.ExecutionID === ExecutionID && row.Attempt === Attempt && row.State === 'SUCCEEDED');
  requireFact(matched.some(row => row.OperationType === 'PROVIDER_DISPATCH') &&
    matched.some(row => row.OperationType === 'GIT_INDEX_STAGE' && row.WorktreePath === GitWorktree &&
      row.ObservedSHA === op.BeforeSHA && row.IndexAfter === op.IndexBefore), 'worker dispatch or staged index receipt missing');

  const expected = Commitment.RequiredEvidence.Artifacts;
  const artifacts = {};
  for (const path of task.ResultArtifacts ?? []) {
    requireFact(await insideWorktree(GitWorktree,path), 'artifact escaped worktree');
    const name = relative(GitWorktree,path).split(sep).join('/');
    requireFact(!isAbsolute(name) && expected.includes(name) && !Object.hasOwn(artifacts,name), 'unexpected artifact path');
    artifacts[name] = path;
  }
  requireFact(expected.length && sameFiles(Object.keys(artifacts),expected), 'required artifacts incomplete');
  const output = join(directory,'output.jsonl');
  const events = await readExecutionJournal(output,{strict:true});
  const filtered = events.filter(e => e.MissionID===MissionID && e.TaskID===TaskID && e.ExecutionID===ExecutionID);
  const nonces = new Set(filtered.filter(e=>e.EventType==='TEST_COMPLETED' && e.Provenance==='executor').map(e=>e.Payload?.Nonce));
  const [Nonce] = nonces;
  requireFact(nonces.size===1 && /^[a-f0-9-]{36}$/u.test(Nonce), 'test nonce unavailable or inconsistent');
  const Commands = acceptancePlan(task.Acceptance,{contract:true}).commands;
  const binding = {MissionID,TaskID,ExecutionID,Attempt,Nonce,Commands};
  const trusted = trustedTestResults(events,binding);
  const Snapshot = latestSnapshot(filtered.filter(e=>e.Provenance==='executor'),binding);
  requireFact(Snapshot?.Complete && Snapshot.HEAD===op.BeforeSHA && Commands.length &&
    !trusted.Conflicts.length && !trusted.Untrusted && Commands.every(command=>trusted.Results[command.name]===0),
    'test results or worktree snapshot cannot be verified');

  const scratch = await mkdtemp(join(tmpdir(),'jinka-acceptance-'));
  const receipt = join(directory,recoveryID+'.json');
  const git = (args,env) => exec('git',['--no-optional-locks',...args],{cwd:GitWorktree,env,windowsHide:true,timeout:10000})
    .then(result=>result.stdout.trim());
  try {
    const originalIndex = {...process.env,GIT_INDEX_FILE:join(scratch,'before-staging.index')};
    const head = await worktreeHead(GitWorktree);
    const prepared = await readFile(receipt,'utf8').then(JSON.parse).catch(error=>{if(error.code!=='ENOENT')throw error;return null;});
    if (prepared) requireFact(prepared.RecoveryID===recoveryID && prepared.OperationID===operationID &&
      prepared.Phase==='EVIDENCE_PENDING','recovery prepare receipt changed');
    let proof = prepared?.Manifest ?? null;
    const check = async () => {
      requireFact(await gitIndexDigest(GitWorktree)===op.IndexBefore, 'index changed');
      const different = (await git(['diff','--cached','--no-renames','--name-only','-z',op.BeforeSHA])).split('\0').filter(Boolean);
      requireFact(sameFiles(different,expected), 'unexpected staged files');
      await git(['diff','--quiet','--']);
      requireFact(!await git(['ls-files','--others','--exclude-standard']), 'unexpected untracked files');
      const options = { RequiredArtifacts:[...Object.values(artifacts),task.LogPath], ExecutionID,
        CommitmentID:Commitment.CommitmentID, MissionID, TaskID, Attempt, CodeSHA:op.BeforeSHA,
        WorktreeFingerprint:Snapshot.Fingerprint, RequireReviewer:true, ReviewerID:reviewer.AgentID,
        RequiredCommands:Commands.map(c=>c.name) };
      const report=await verifyEvidenceManifest(proof,{expected:options});
      const required = new Map(Commitment.RequiredEvidence.Commands.map(entry => [entry.Name,entry.Command]));
      requireFact(report.Verdict==='PASS' && proof?.Commands?.length===required.size &&
        proof.Commands.every(c=>trusted.Results[c.Name]===c.ExitCode && required.get(c.Name)===c.Command),
        'stored evidence changed');
    };
    if (head===op.BeforeSHA) {
      requireFact(op.State!=='SUCCEEDED', 'already completed commit moved');
      await git(['read-tree',op.BeforeSHA],originalIndex);
      const preStage = ()=>worktreeState(GitWorktree,{env:originalIndex});
      const review = await commitmentAcceptance({contracts:new Map([[TaskID,Commitment]]),reviewer,
        headOf:worktreeHead,fingerprintOf:preStage,inside:insideWorktree,
        testsFor:async()=>({...trusted,Snapshot})})(task,{code:0,artifacts,tests:trusted.Results});
      requireFact(review.Ok,'original verification failed: '+(review.Code ?? review.Reason));
      if (!proof) {
        proof=review.Manifest;
        const temp=receipt+'.'+process.pid+'.pending';
        try { await writeSynced(temp,JSON.stringify({RecoveryID:recoveryID,OperationID:operationID,Phase:'EVIDENCE_PENDING',Manifest:proof})+'\n','wx'); await renameRetrying(temp,receipt); }
        finally { await rm(temp,{force:true}); }
      }
    } else requireFact(proof && await exactCommitTransition(op,head),'commit receipt or exact ref transition missing');
    await check();
    const commit = await completeInterruptedCommit(op,scratch,check);
    await fault?.('AFTER_COMMIT');
    const unresolved = await reconcileGitOperations(directory);
    requireFact(!unresolved.length,'Git journal is still unresolved');
    const settled = (await readOperationJournal(directory)).Operations[operationID];
    requireFact(settled?.State==='SUCCEEDED' && settled.ObservedSHA===commit,'commit completion not recorded');
    await fault?.('AFTER_GIT_JOURNAL');
    await check();
    const seal = await worktreeState(GitWorktree);
    requireFact(seal?.Complete && !seal.Dirty && seal.HEAD===commit,'committed worktree changed');
    const fact = { RecoveryID:recoveryID, OperationID:operationID, SourceAttempt:Attempt, SourceExecutionID:ExecutionID,
      CommitmentID:Commitment.CommitmentID, OriginalCommitmentStatus:Commitment.Status, CommitmentTransition:{From:'EVIDENCE_PENDING',To:'VERIFIED',Actor:reviewer.AgentID},
      Commit:commit, ManifestSHA256:proof.ManifestSHA256 };
    if (!events.some(e=>e.Provenance==='controller' && e.EventType==='WORKER_ACCEPTANCE_RECOVERED' &&
        e.Payload?.RecoveryID===recoveryID)) await missionOutputStore(output).append({MissionID,TaskID,ExecutionID,
      EventType:'WORKER_ACCEPTANCE_RECOVERED',Provenance:'controller',Payload:fact});
    await fault?.('AFTER_ACCEPTANCE_EVENT');
    await store.acceptRecoveredWorker(TaskID,fact,proof,seal);
    return fact;
  } finally { await rm(scratch,{recursive:true,force:true}); }
}

