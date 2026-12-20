// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { appendSynced, renameRetrying } from './mission-durable-io.js';

const exec = promisify(execFile);
const chains = new Map();
const safe = (id) => { if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) throw new Error(`Invalid checkpoint ID: ${id}`); return id; };
const hash = (text) => createHash('sha256').update(text).digest('hex');
const atomic = async (path, text) => {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx');
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    await renameRetrying(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
};
const git = async (cwd, args) => exec('git', args, { cwd, windowsHide: true, timeout: 5000 })
  .then((result) => result.stdout.trim(), () => 'UNKNOWN');

export const inspectWorktree = async (task) => {
  if (!task.GitWorktree) return null;
  const cwd = task.GitWorktree;
  const [head, branch, status, diff, untracked] = await Promise.all([
    git(cwd, ['rev-parse', 'HEAD']), git(cwd, ['branch', '--show-current']),
    git(cwd, ['status', '--porcelain=v1']), git(cwd, ['diff', '--stat']),
    git(cwd, ['ls-files', '--others', '--exclude-standard'])]);
  return { TaskID: task.TaskID, WorktreePath: cwd, Branch: branch, HEAD: head, Status: status,
    ChangedFiles: status === 'UNKNOWN' ? 'UNKNOWN' : status.split('\n').filter(Boolean).map((line) => line.slice(3)),
    UntrackedFiles: untracked === 'UNKNOWN' ? 'UNKNOWN' : untracked.split('\n').filter(Boolean), DiffSummary: diff };
};

export const missionCheckpointStore = (base, projectID, missionID) => {
  const directory = resolve(base, safe(projectID), safe(missionID));
  const manifestPath = join(directory, 'manifest.json');
  const journal = join(directory, 'agent-executions.jsonl');
  const flush = () => chains.get(directory) ?? Promise.resolve();
  const save = (snapshot) => {
    const operation = flush().then(async () => {
      await mkdir(directory, { recursive: true });
      const previous = await load().catch((error) => {
        if (['ENOENT', 'EISDIR'].includes(error.code)) return null;
        throw error;
      });
      if (snapshot.UpdatedAt && previous?.snapshot.UpdatedAt > snapshot.UpdatedAt) return previous.manifest;
      const executionStates = new Map();
      let executionSequence = 0;
      const raw = await readFile(journal, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
      for (const line of raw.split(/\r?\n/).filter(Boolean)) {
        const event = JSON.parse(line);
        executionStates.set(event.ExecutionID, event.Status);
        executionSequence = Math.max(executionSequence, event.Sequence);
      }
      for (const attempt of [...(snapshot.SupervisorExecutions ?? []),
        ...(snapshot.Tasks ?? []).flatMap((task) => task.Attempts ?? [])]) {
        if (!attempt.ExecutionID || executionStates.get(attempt.ExecutionID) === attempt.Status) continue;
        const event = { ...attempt, Sequence: ++executionSequence, RecordedAt: new Date().toISOString() };
        await appendSynced(journal, `${JSON.stringify(event)}\n`);
        executionStates.set(attempt.ExecutionID, attempt.Status);
      }
      const text = `${JSON.stringify(snapshot, null, 2)}\n`;
      JSON.parse(text);
      const digest = hash(text);
      const name = `checkpoint-${digest}.json`;
      await atomic(join(directory, name), text);
      const prior = previous ? [previous.manifest, ...(previous.manifest.History ?? [])] : [];
      const History = [...new Map(prior.filter(item => item.SHA256 !== digest)
        .map(({ Checkpoint, SHA256, SavedAt }) => [SHA256, { Checkpoint, SHA256, SavedAt }])).values()].slice(0, 4);
      const manifest = { ProjectID: projectID, MissionID: missionID, Checkpoint: name,
        SHA256: digest, SavedAt: new Date().toISOString(), History };
      await atomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      await atomic(join(directory, 'task-states.json'), `${JSON.stringify(snapshot.Tasks ?? [], null, 2)}\n`);
      return manifest;
    });
    const guarded = operation.catch(() => {});
    chains.set(directory, guarded);
    guarded.then(() => { if (chains.get(directory) === guarded) chains.delete(directory); });
    return operation;
  };
  const load = async (sha256 = null) => {
    const manifest = sha256 === null ? JSON.parse(await readFile(manifestPath, 'utf8')) :
      { ProjectID: projectID, MissionID: missionID, Checkpoint: `checkpoint-${sha256}.json`, SHA256: sha256 };
    if (manifest.ProjectID !== projectID || manifest.MissionID !== missionID ||
      !/^[a-f0-9]{64}$/.test(manifest.SHA256) || manifest.Checkpoint !== `checkpoint-${manifest.SHA256}.json`) {
      throw new Error(`Checkpoint integrity failure: ${missionID}`);
    }
    const text = await readFile(join(directory, manifest.Checkpoint), 'utf8');
    if (hash(text) !== manifest.SHA256) throw new Error(`Checkpoint integrity failure: ${missionID}`);
    const snapshot = JSON.parse(text);
    if (sha256 !== null && (snapshot.ProjectID !== projectID || snapshot.MissionID !== missionID)) {
      throw new Error(`Checkpoint integrity failure: ${missionID}`);
    }
    return { manifest, snapshot };
  };
  const recent = async () => {
    const current = await load().catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!current) return [];
    let prior = current.manifest.History;
    if (prior === undefined) {
      // Read older manifests created before checkpoint generations were linked explicitly.
      const candidates = (await readdir(directory)).filter((name) =>
        /^checkpoint-[a-f0-9]{64}\.json$/.test(name) && name !== current.manifest.Checkpoint);
      const ordered = await Promise.all(candidates.map(async name => ({ name, time: (await stat(join(directory, name))).mtimeMs })));
      ordered.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
      prior = ordered.filter(entry => Math.floor(entry.time) <= Date.parse(current.manifest.SavedAt)).slice(0, 4)
        .map(({ name, time }) => ({ Checkpoint: name, SHA256: name.slice(11, -5), SavedAt: new Date(time).toISOString() }));
    }
    const integrity = () => new Error(`Checkpoint integrity failure: ${missionID}`);
    if (!Array.isArray(prior) || prior.length > 4) throw integrity();
    const seen = new Set([current.manifest.SHA256]);
    const history = await Promise.all(prior.map(async (entry) => {
      if (!entry || !/^[a-f0-9]{64}$/.test(entry.SHA256) || entry.Checkpoint !== `checkpoint-${entry.SHA256}.json` ||
          !Number.isFinite(Date.parse(entry.SavedAt)) || seen.has(entry.SHA256)) throw integrity();
      seen.add(entry.SHA256);
      const text = await readFile(join(directory, entry.Checkpoint), 'utf8');
      if (hash(text) !== entry.SHA256) throw integrity();
      const snapshot = JSON.parse(text);
      if (snapshot.ProjectID != null && snapshot.ProjectID !== projectID ||
          snapshot.MissionID != null && snapshot.MissionID !== missionID) throw integrity();
      return { ProjectID: projectID, MissionID: missionID, Checkpoint: entry.Checkpoint,
        SHA256: entry.SHA256, SavedAt: entry.SavedAt, Status: snapshot.Status };
    }));
    return [{ ...current.manifest, Status: current.snapshot.Status }, ...history];
  };
  const scopedResume = (task, snapshot) => {
    const git = snapshot.Git?.find((item) => item?.TaskID === task.TaskID);
    return JSON.stringify({
      LastConfirmedStep: task.CurrentStep?.slice(0, 512) ?? null,
      HEAD: git?.HEAD ?? null, Branch: git?.Branch ?? task.GitBranch ?? null,
      Dependencies: (snapshot.Tasks ?? []).filter((item) => (task.Dependencies ?? []).includes(item.TaskID))
        .map((item) => ({ TaskID: item.TaskID, Status: item.Status, Verification: item.Verification })),
      Verification: task.Verification,
      Instruction: 'Inspect the assigned worktree, preserve uncommitted work, and avoid repeating successful operations.'
    });
  };
  const resumeContext = async (task, snapshot, events = []) => {
    const gitState = snapshot.Git?.find((item) => item?.TaskID === task.TaskID);
    const successful = (snapshot.Tasks ?? []).filter((item) => item.Status === 'SUCCESS');
    const relevant = events.filter((event) => event.TaskID === task.TaskID);
    const messages = relevant.filter((event) => ['AGENT_MESSAGE', 'FINAL_RESPONSE'].includes(event.EventType));
    const text = [
      `# Resume ${task.TaskID}`, '', '## Original user mission', snapshot.OriginalPrompt ?? 'ORIGINAL PROMPT NOT AVAILABLE',
      '', '## Task description', task.Description ?? task.Title ?? '', '', '## Acceptance criteria',
      JSON.stringify(task.Acceptance ?? {}, null, 2), '', '## Completed tasks',
      ...successful.map((item) => `- ${item.TaskID}: ${item.Summary ?? item.Title ?? 'completed'}`),
      '', '## Last confirmed step', task.CurrentStep ?? 'UNKNOWN', '', '## Last saved agent messages',
      ...messages.slice(-5).map((event) => `- ${typeof event.Payload === 'string' ? event.Payload : JSON.stringify(event.Payload)}`),
      '', '## Relevant execution events', ...relevant.slice(-20).map((event) =>
        `- ${event.Sequence} ${event.EventType}: ${JSON.stringify(event.Payload)}`),
      '', '## Existing Git state', `Branch: ${gitState?.Branch ?? task.GitBranch ?? 'UNKNOWN'}`,
      `HEAD: ${gitState?.HEAD ?? 'UNKNOWN'}`, `Changed files: ${JSON.stringify(gitState?.ChangedFiles ?? 'UNKNOWN')}`,
      `Diff summary: ${gitState?.DiffSummary ?? 'UNKNOWN'}`, '', '## Existing test results',
      JSON.stringify(task.Verification ?? {}, null, 2), '', '## Remaining work',
      task.Status === 'SUCCESS' ? 'None.' : `Complete ${task.TaskID} against its acceptance criteria.`, '',
      'Inspect existing files before changing them. Do not repeat successful operations. Do not overwrite existing uncommitted work.', ''
    ].join('\n');
    const folder = join(directory, 'resume-context');
    await mkdir(folder, { recursive: true });
    await atomic(join(folder, `${safe(task.TaskID)}.md`), text);
    return text;
  };
  const saveReport = async (report) => { await mkdir(directory, { recursive: true });
    await atomic(join(directory, 'recovery-report.json'), `${JSON.stringify(report, null, 2)}\n`); return report; };
  return Object.freeze({ directory: () => directory, save, load, recent, resumeContext, scopedResume, saveReport, flush });
};

export const listMissionCheckpoints = async (base) => {
  let projects;
  try { projects = await readdir(base); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const found = [];
  for (const project of projects) {
    for (const mission of await readdir(join(base, project))) {
      try { found.push(await missionCheckpointStore(base, project, mission).load()); }
      catch (error) { if (error.code !== 'ENOENT') found.push({ error: error.message, project, mission }); }
    }
  }
  return found;
};
