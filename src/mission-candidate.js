// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, realpath, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { writeSynced } from './mission-durable-io.js';
import { readOperationJournal } from './mission-evidence.js';
import { acceptedEvidenceFindings } from './mission-commitments.js';
import { isAncestor } from './mission-git-reconciliation.js';

const exec = promisify(execFile);
const git = async (cwd,...args) => (await exec('git',args,{cwd,windowsHide:true})).stdout.trim();
const key = p => process.platform==='win32' ? resolve(p).toLowerCase() : resolve(p);
const deny = why => { throw new Error('CANDIDATE_SCOPE: '+why); };

async function physical(path) {
  try { await lstat(path); }
  catch(error) {
    if(error.code!=='ENOENT') throw error;
    await physical(dirname(path));
    return;
  }
  if(key(await realpath(path))!==key(path)) deny('redirected path');
}

export function candidateIntegration(grant, project, workspace, worktrees) {
  const repo = resolve(project.GitRepository);
  const check = async missionID => {
    if(!grant || missionID!==grant.MissionID || grant.ProjectID!==project.ProjectID ||
        project.IntegrationPolicy!=='ONE_TIME_CANDIDATE' || project.DefaultBranch!==grant.CandidateBranch ||
        !/^candidate\/[a-z0-9][a-z0-9-]*$/u.test(grant.CandidateBranch) ||
        key(repo)!==key(join(workspace,'project')) || key(repo)!==key(project.RootDirectory) ||
        key(worktrees)!==key(join(workspace,'runtime','worktrees',grant.ProjectID))) deny('project or mission');
    await Promise.all([physical(repo),physical(worktrees)]);
    const [top,common,worktreesList,head,remotes,dirty] = await Promise.all([
      git(repo,'rev-parse','--show-toplevel'),git(repo,'rev-parse','--path-format=absolute','--git-common-dir'),
      git(repo,'worktree','list','--porcelain'),git(repo,'rev-parse','refs/heads/'+grant.CandidateBranch),git(repo,'remote'),git(repo,'status','--porcelain')]);
    if(key(top)!==key(repo) || key(common)!==key(join(repo,'.git')) || worktreesList.split(/\r?\n/u).includes('branch refs/heads/'+grant.CandidateBranch) ||
        head!==grant.BaseSHA || remotes || dirty) deny('Git target differs from approved clean candidate baseline');
  };
  const checkCommitIdentity = async () => {
    try {
      await Promise.all([git(repo, 'var', 'GIT_AUTHOR_IDENT'), git(repo, 'var', 'GIT_COMMITTER_IDENT')]);
    } catch {
      deny('Git author or committer identity unavailable in the isolated repository');
    }
  };
  async function tree(missionID,taskID,path,exists) {
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u.test(taskID) || missionID!==grant.MissionID ||
        key(path)!==key(join(worktrees,missionID,taskID))) deny('worktree path');
    await physical(path);
    if(!exists) return;
    const [top,common,ref]=await Promise.all([git(path,'rev-parse','--show-toplevel'),
      git(path,'rev-parse','--path-format=absolute','--git-common-dir'),git(path,'symbolic-ref','HEAD')]);
    if(key(top)!==key(path) || key(common)!==key(join(repo,'.git')) || ref!=='refs/heads/jinka/'+missionID+'/'+taskID)
      deny('worktree identity');
  }
  async function dependencyBase(state, task, verifyFiles = true) {
    const dependencies = task.Dependencies.map(id => state.Tasks.find(input => input.TaskID === id));
    if (dependencies.some(input => !input || input.Status !== 'SUCCESS' ||
        !input.Verification?.Reviewer || !input.VerifiedEvidence?.AcceptedFingerprint))
      deny('unverified worker dependency');
    if (verifyFiles && (await acceptedEvidenceFindings({ ...state, Tasks: dependencies })).length)
      deny('stale worker dependency evidence');

    let base = grant.BaseSHA;
    for (const input of dependencies) {
      await tree(state.MissionID, input.TaskID, input.GitWorktree, true);
      const head = input.VerifiedEvidence.AcceptedHead;
      if (head !== await git(input.GitWorktree, 'rev-parse', 'HEAD') ||
          !await isAncestor(repo, grant.BaseSHA, head)) deny('worker dependency moved');
      if (await isAncestor(repo, base, head)) base = head;
      else if (!await isAncestor(repo, head, base)) deny('worker dependencies require a verified merge');
    }
    return base;
  }
  async function sources(state,task,inputs,directory) {
    await check(state.MissionID);
    if(state.ProjectID!==grant.ProjectID || state.OriginalPromptSHA256!==grant.PromptSHA256 ||
        !task.Acceptance?.tests?.length || !inputs.length || inputs.length!==state.Tasks.filter(t=>t.Kind!=='integration').length ||
        state.Tasks.filter(t=>t.Kind==='integration').length!==1) deny('incomplete integration plan');
    const journal=await readOperationJournal(directory);
    if(journal.Findings.length) deny('operation journal');
    for(const input of inputs) {
      await tree(state.MissionID,input.TaskID,input.GitWorktree,true);
      const proof=input.VerifiedEvidence;
      const expectedBase = await dependencyBase(state, input, false);
      if(!input.Verification?.Reviewer || !proof?.AcceptedFingerprint || !input.EvidenceManifest?.Commands?.length ||
          input.EvidenceManifest.Commands.some(c=>c.ExitCode!==0) || input.Commitment?.BaseCommit!==expectedBase ||
          proof.AcceptedHead!==await git(input.GitWorktree,'rev-parse','HEAD')) deny('missing or stale evidence');
      if(proof.AcceptedHead!==expectedBase && !Object.values(journal.Operations).some(op=>op.OperationType==='GIT_COMMIT' &&
        op.State==='SUCCEEDED' && op.MissionID===state.MissionID && op.TaskID===input.TaskID && op.ExecutionID===input.ExecutionID &&
        op.BeforeSHA===expectedBase && op.ObservedSHA===proof.AcceptedHead)) deny('unattributed source commit');
    }
  }
  const available = async directory => {
    await physical(directory);
    try { await lstat(join(directory,'candidate-grant.json')); }
    catch (error) { if (error.code==='ENOENT') return true; throw error; }
    deny('grant already used');
  };
  const claim = async (missionID, promptSHA256, directory) => {
    await check(missionID);
    if (promptSHA256 !== grant.PromptSHA256) deny('prompt digest');
    await physical(directory);
    await mkdir(directory, { recursive: true });
    await writeSynced(join(directory,'candidate-grant.json'), JSON.stringify(grant)+'\n', 'wx')
      .catch(error => { if (error.code==='EEXIST') deny('grant already used'); throw error; });
  };
  return {check,checkCommitIdentity,tree,dependencyBase,sources,claim,available,BaseSHA:grant.BaseSHA,Branch:grant.CandidateBranch};
}
