// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { missionResourceLimits, resourceTimeSignal } from './mission-resources.js';
import { tracksExternally } from './mission-budget-governance.js';
import { normalizeMissionBudgetUSD } from './mission-budget-ledger.js';
import { join } from 'node:path';
import { missionStore } from './mission-state.js';
import { requireProjectID } from './mission-projects.js';
import { auditArtifacts } from './mission-onboarding.js';

export const atomicPrompt = (prompt) => prompt.length <= 160 && !/[\n;]/.test(prompt) &&
  !/\b(?:and|then)\b|\sи\s|(?:^|\s)\d+[.)]/i.test(prompt);

export const promptHistory = (base, projectID) => {
  const file = join(base, projectID, 'prompts.jsonl');
  let chain = Promise.resolve();
  const entries = async () => {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const byID = new Map();
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      byID.set(event.PromptID, { ...(byID.get(event.PromptID) ?? {}), ...event });
    }
    return [...byID.values()];
  };
  const append = (event) => {
    const operation = chain.then(async () => {
      await mkdir(join(base, projectID), { recursive: true });
      await appendFile(file, `${JSON.stringify(event)}\n`);
    });
    chain = operation.catch(() => {});
    return operation;
  };
  return Object.freeze({
    list: entries,
    search: async (query) => (await entries()).filter((entry) => entry.OriginalPrompt?.toLowerCase().includes(query.toLowerCase())),
    show: async (id) => (await entries()).find((entry) => entry.PromptID === id) ?? null,
    append,
    path: () => file
  });
};

export const missionPrompts = (projects, missionBase, historyBase, supervisor, { autoIntegrate = () => false, bindLimits = null, configureGovernance = null, defaultMissionBudgetUSD = null, retrieveProjectMemory = async () => [], resourceConfig = null, estimateHistory = null, defaultBudgetControlMode = 'INTERNAL' } = {}) => {
  const submit = async (original, { projectID, requestedProfile = null,
    atomic, templateID = null, budgetUsd, budgetPolicy, workerProfiles, candidateMissionID, claimCandidate, recoveredPlan, resourceLimits } = {}) => {
    if (typeof original !== 'string' || !original.trim()) throw new Error('Prompt is empty');
    requireProjectID(projectID);
    const project = projects.get(projectID);
    if (!project || !project.Enabled) throw new Error(`Project unavailable: ${projectID}`);
    const MissionID = candidateMissionID ?? `mission-${randomUUID()}`;
    const PromptID = `prompt-${randomUUID()}`;
    const history = promptHistory(historyBase, projectID);
    const record = { PromptID, MissionID, OriginalPrompt: original, CreatedAt: new Date().toISOString(),
      ProjectID: projectID, RequestedProfile: requestedProfile, ...(workerProfiles ? { WorkerProfiles: workerProfiles } : {}), TemplateID: templateID,
      Status: 'PLANNED', ResultSummary: null };
    const store = missionStore(missionBase, MissionID);
    const limits=resourceConfig ? missionResourceLimits(project,resourceLimits,resourceConfig,record.CreatedAt) : null;
    const signal=resourceTimeSignal(limits);
    await claimCandidate?.(store.directory());
    if (budgetPolicy !== undefined) {
      if (!configureGovernance) throw new Error('BUDGET_LEDGER_NOT_CONFIGURED');
      if (budgetUsd !== undefined) throw new Error('BUDGET_CONFLICTING_MISSION_SETTINGS');
      await configureGovernance(MissionID,budgetPolicy,0,'LOCAL_AUTHENTICATED_OWNER');
    }
    const binding = await bindLimits?.(MissionID,budgetUsd,{newMission:true});
    const mode=budgetPolicy?.Mode ?? binding?.BudgetControlMode ??
      (binding || budgetUsd!==undefined ? 'INTERNAL' : defaultBudgetControlMode);
    const limit = tracksExternally(mode) ? null :
      budgetPolicy?.LimitUSD != null ? normalizeMissionBudgetUSD(budgetPolicy.LimitUSD) :
        binding?.MissionBudgetUSD ?? (budgetUsd === undefined ? defaultMissionBudgetUSD : normalizeMissionBudgetUSD(budgetUsd));
    const isAtomic = atomic ?? (!workerProfiles && atomicPrompt(original));
    try {
    if (recoveredPlan) {
      const {tasks,...PlanRecovery}=recoveredPlan;
      await store.create({Wish:original,Tasks:tasks,ResourceLimits:limits,PlanRecovery});
    } else await supervisor.plan(store, original, { atomic: isAtomic, workerProfiles, resourceLimits:limits, signal,
      estimateHistory:!isAtomic && !candidateMissionID ? estimateHistory : null,
      promptID: PromptID, projectID,
      projectMemory: isAtomic ? [] : await retrieveProjectMemory(project, { query: original, paths: [] }),
      profileID: requestedProfile ?? project.DefaultWorkerProfile, projectRoot: project.RootDirectory,
      acceptance: templateID === 'EN_PROJECT_AUDIT' ? { artifacts: auditArtifacts, tests: [] } : null,
      autoIntegrate: autoIntegrate(project) });
    } catch (error) {
      if (!signal?.aborted) throw error;
      await store.create({Wish:original,ResourceLimits:limits});
      await store.pause(signal.reason.message,true);
      await store.recordResourceOutcome();
      record.Status='PARTIAL';
      record.ResultSummary=signal.reason.message;
    }
    const state = await store.setIdentity(projectID,PromptID,limit,mode);
    await history.append(record);
    const wishes = join(store.directory(), 'wishes');
    await mkdir(wishes, { recursive: true });
    for (const task of state.Tasks) {
      const markdown = `# ${task.Title}\n\n${task.Description || original}\n\nTaskID: ${task.TaskID}\nDependencies: ${task.Dependencies.join(', ') || 'none'}\n`;
      await writeFile(join(wishes, `${task.TaskID}.md`), markdown, { flag: 'wx' });
    }
    return { project: { ...project }, record, state, store, history };
  };
  return Object.freeze({ submit, reuse: async (projectID, promptID) => {
    requireProjectID(projectID);
    const previous = await promptHistory(historyBase, projectID).show(promptID);
    if (!previous) throw new Error(`Unknown prompt: ${promptID}`);
    return submit(previous.OriginalPrompt, { projectID, requestedProfile: previous.RequestedProfile, workerProfiles: previous.WorkerProfiles });
  } });
};
