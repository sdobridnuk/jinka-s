// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { observeMission } from './mission-observer.js';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { requireProjectID } from './mission-projects.js';

const inside = (parent, child) => {
  if (!parent) return false;
  const delta = relative(resolve(parent), resolve(child));
  return delta === '' || (!delta.startsWith('..') && !isAbsolute(delta));
};

export const projectForDirectory = (projects, directory) => {
  const matches = projects.filter((project) => project.Enabled &&
    (inside(project.RootDirectory, directory) || inside(project.GitRepository, directory)));
  if (matches.length > 1) throw new Error('Working directory matches multiple projects; pass an explicit projectID');
  return matches[0] ?? null;
};

const clientProjectSelection = (list, cwd) => {
  let current = null;
  let generation = 0;
  return {
    current: () => current,
    select: async (id) => {
      const projectID = requireProjectID(id);
      const requested = ++generation;
      const project = (await list()).find((entry) => entry.ProjectID === projectID && entry.Enabled);
      if (!project) throw new Error(`Project unavailable: ${projectID}`);
      if (requested === generation) current = project;
      return project;
    },
    restore: async (directory = cwd) => {
      const requested = ++generation;
      const project = projectForDirectory(await list(), directory);
      if (requested === generation) current = project;
      return project;
    }
  };
};

export const missionClientSession = (app, { cwd = process.cwd() } = {}) => {
  const selection = clientProjectSelection(() => app.projects.list(), cwd);
  return Object.freeze({ ...app,
    projects: Object.freeze({ ...app.projects, current: selection.current }),
    selectProject: selection.select,
    restoreProject: selection.restore });
};

export const missionClientApplication = (client, config, { cwd = process.cwd() } = {}) => {
  const rpc = client.request;
  const clientID = randomUUID();
  const selection = clientProjectSelection(() => rpc('project_list'), cwd);
  return Object.freeze({
    projects: {
      list: () => rpc('project_list'),
      current: selection.current,
      status: () => rpc('project_status')
    },
    goals: {
      list: (options = {}) => rpc('goals_list', options),
      show: goalID => rpc('goal_show', { goalID }),
      create: goal => rpc('goal_create', { goal }),
      fromBacklog: input => rpc('goal_from_backlog', input),
      action: (goalID, action, revision) => rpc('goal_action', { goalID, action, revision }),
      history: goalID => rpc('goal_history', { goalID }),
      evidence: goalID => rpc('goal_evidence', { goalID }),
      quota: () => rpc('goal_quota'),
      capabilities: () => rpc('goal_capabilities')
    },
    backlog: {
      list: (projectID, { offset, limit } = {}) => rpc('engineering_backlog_list', { projectID, offset, limit }),
      show: (projectID, itemID) => rpc('engineering_backlog_show', { projectID, itemID }),
      ingest: (projectID, finding) => rpc('engineering_backlog_ingest', { projectID, finding }),
      update: (projectID, itemID, update) => rpc('engineering_backlog_update', { projectID, itemID, update })
    },
    registerProject: (project) => rpc('project_register', { project }),
    projectContext: (projectID) => rpc('project_context', { projectID }),
    refreshProjectContext: (projectID) => rpc('project_refresh', { projectID }),
    inspectProjectMemory: (projectID) => rpc('project_memory_inspect', { projectID }),
    retrieveProjectMemory: (projectID, { query, paths } = {}) => rpc('project_memory', { projectID, query, paths }),
    recordProjectMemory: (projectID, entry) => rpc('project_memory_record', { projectID, entry }),
    amendProjectMemory: (projectID, amendment) => rpc('project_memory_amend', { projectID, amendment }),
    promptTemplates: () => rpc('prompt_templates'),
    promptTemplate: (templateID) => rpc('prompt_template', { templateID }),
    chatHistory: (projectID) => rpc('chat_history', { projectID }),
    chatSend: (question, { projectID, requestedProfile = null, meta = {} } = {}) =>
      rpc('chat_send', { question, projectID, requestedProfile, meta }),
    chatRetry: (messageID, { projectID, requestedProfile = null, meta = {} } = {}) =>
      rpc('chat_retry', { messageID, projectID, requestedProfile, meta }),
    selectProject: selection.select,
    restoreProject: selection.restore,
    submit: async (prompt, { projectID, workers, atomic, templateID, requestedProfile } = {}) => {
      const created = await rpc('mission_create', { prompt, projectID, workers, atomic, templateID, requestedProfile });
      return { ...created, completion: Promise.resolve({ Status: 'SCHEDULED', MissionID: created.MissionID }) };
    },
    reuse: async (projectID, promptID) => {
      const created = await rpc('history_reuse', { projectID, promptID });
      return { ...created, completion: Promise.resolve({ Status: 'SCHEDULED', MissionID: created.MissionID }) };
    },
    observeMission: ({ missionID, projectID, signal, frame, connection }) =>
      observeMission({ rpc, missionID, projectID, signal, frame, connection, includeLedger: true, emit() {} }),
    missionStatus: (missionID) => rpc('mission_status', { missionID }),
    missionQuery: (missionID, projectID) => rpc('mission_query', { missionID, projectID }),
    missionSignal: (missionID, { projectID, messageID, taskID, text, action }) =>
      rpc('mission_signal', { missionID, projectID, messageID, taskID, text, action }),
    missionUpdate: (missionID, { projectID, updateID, type, ...change }) =>
      rpc('mission_update', { missionID, projectID, updateID, type, change }),
    taskLog: (missionID, taskID) => rpc('task_log', { missionID, taskID }),
    outputReplay: (missionID, options = {}) => rpc('output_replay', { missionID, ...options }),
    outputWait: (missionID, options = {}) => rpc('output_wait', { missionID, ...options }),
    agentInbox: (missionID, agentID) => rpc('agent_inbox', { missionID, agentID }),
    agentMessage: (missionID, agentID, text) => rpc('agent_message', { missionID, agentID, text }),
    agentFollowUp: (missionID, agentID) => rpc('agent_followup', { missionID, agentID }),
    missionTree: (missionID, options = {}) => rpc('mission_tree', { missionID, color: options.color ?? false,
      collapsed: [...(options.collapsed ?? [])] }),
    history: (projectID) => ({
      list: () => rpc('history_list', { projectID }),
      search: (query) => rpc('history_search', { projectID, query }),
      show: (promptID) => rpc('history_show', { projectID, promptID })
    }),
    worktrees: (projectID) => rpc('worktree_list', { projectID }),
    worktreeDiff: (missionID, taskID, page) => rpc('worktree_diff', { missionID, taskID, ...(page ? {page} : {}) }),
    status: () => rpc('status'),
    launchPreflight: projectID => rpc('mission_launch_preflight',{projectID}),
    budgetLimits: (missionID) => rpc('budget_limits', { missionID }),
    saveBudgetLimits: (limits, version) => rpc('budget_limits_save', { limits, version }),
    statusSnapshot: (options = {}) => rpc('status_snapshot', { clientID, ...options }),
    health: () => rpc('health'),
    shutdown: () => rpc('shutdown'),
    close: () => client.close(),
    diagnostics: () => client.diagnostics?.(),
    agents: () => rpc('agent_list'),
    modelReputation: (mode,selectors) => rpc('model_reputation',{mode,selectors}),
    aiTeam: () => rpc('ai_team'),
    updateAiTeam: (change) => rpc('ai_team_update', change),
    scheduler: { stop: (missionID) => rpc('mission_stop', { missionID }).then((value) => value.Pausing ?? value.Stopped) },
    resume: (missionID, taskID = null, resumePrompt = null) => rpc('mission_resume', { missionID, taskID, resumePrompt }),
    resumePreview: (missionID, taskID = null) => rpc('mission_resume_preview', { missionID, taskID }),
    recovery: () => rpc('recovery_list'),
    retry: (missionID, taskID, profileID) => rpc('mission_retry', { missionID, taskID, profileID }),
    merge: (missionID, taskID) => rpc('mission_merge', { missionID, taskID }),
    councilParticipants: config.council.participants,
    council: {
      prepare: (question, _participants, scope) => rpc('council_prepare', { question, ...scope }),
      approve: (councilID, options) => rpc('council_approve', { councilID, ...options }),
      start: (councilID) => rpc('council_start', { councilID }),
      result: (councilID) => rpc('council_result', { councilID }),
      list: () => rpc('council_list'),
      decide: (councilID, decision, rationale) => rpc('council_decide', { councilID, decision, rationale })
    }
  });
};
