// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { reputationView } from './model-reputation-view.js';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { engineeringGoalCommand, engineeringGoalView } from './engineering-goal-console.js';
import { commandRegistry, matchCommand } from './mission-command-registry.js';
import { decideWishPreflight, wishPreflight } from './mission-wish-preflight.js';

const treeViews = new WeakMap();
const preflightViews = new WeakMap();
export const clearWishPreflight = (app) => preflightViews.delete(app);
const preflightCommand = (app, input) => {
  const body = input.trim().slice('/preflight'.length).trim();
  if (!body) throw new Error('Usage: /preflight WISH | /preflight accept|edit|reject SUGGESTION_ID [EDITED_WISH]');
  const decision = /^(accept|edit|reject)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/i.exec(body);
  if (decision) {
    const current = preflightViews.get(app);
    if (!current) throw new Error('No active wish preflight; run /preflight WISH first');
    const [, verb, SuggestionID, EditedWish] = decision;
    if (!SuggestionID || verb.toLowerCase() !== 'edit' && EditedWish) throw new Error('Invalid preflight decision syntax');
    const result = decideWishPreflight(current, { Action: verb, SuggestionID, EditedWish });
    preflightViews.set(app, result);
    return { Preflight: result, WishDraft: result.WishDraft, Submitted: false };
  }
  const result = wishPreflight(body);
  preflightViews.set(app, result);
  return { Preflight: result, WishDraft: result.Wish, Submitted: false };
};
const view = (app, id) => {
  if (!treeViews.has(app)) treeViews.set(app, new Map());
  const byMission = treeViews.get(app);
  if (!byMission.has(id)) byMission.set(id, new Set());
  return byMission.get(id);
};

export const missionConsoleCommand = async (app, input, options = {}) => {
  const [name, action, ...rest] = input.trim().split(/\s+/);
  if (name?.startsWith('/') && !matchCommand(input.trim())) throw new Error(`Unknown command: ${name}`);
  const current = app.projects.current()?.ProjectID;
  if (name === '/projects' || (name === '/project' && action === 'list')) return app.projects.list();
  if (name === '/project' && action === 'select') return app.selectProject(rest[0]);
  if (name === '/project' && action === 'status') return app.projects.status();
  if (name === '/project' && action === 'history') return app.history(rest[0] ?? current).list();
  if (name === '/project' && action === 'context') return app.projectContext(current);
  if (name === '/project' && action === 'refresh') {
    const context = await app.refreshProjectContext(current);
    const template = await app.promptTemplate('EN_PROJECT_REFRESH');
    return { Context: context, PromptDraft: template.Text, TemplateID: template.TemplateID };
  }
  if (name === '/project' && action === 'analyze') {
    const template = await app.promptTemplate('EN_PROJECT_AUDIT');
    return { PromptDraft: template.Text, TemplateID: template.TemplateID };
  }
  if (name === '/prompts') return app.promptTemplates();
  if (name === '/goals') return engineeringGoalView(await engineeringGoalCommand(app.goals, action, rest), action ?? 'list');
  if (name === '/missions') return app.status();
  if (name === '/tree' || name === '/mission') {
    const collapsed = view(app, action);
    if (rest[0] === 'collapse') collapsed.add(rest[1]);
    if (rest[0] === 'expand') collapsed.delete(rest[1]);
    return app.missionTree(action, { color: false, collapsed });
  }
  if (name==='/models' && app.modelReputation) {
    const mode=action ?? 'ranking';
    if (!['ranking','reputation','history','reasoning','compare','rules'].includes(mode)) throw new Error('Unknown /models view');
    const report=await app.modelReputation(mode,rest);
    return {...report,ModelReputationLines:reputationView(report)};
  }
  if (name === '/agents' || name === '/models' || name === '/ai-team') return app.aiTeam ? app.aiTeam() : app.agents();
  if (name === '/help') return commandRegistry.filter((entry) => entry.Availability !== 'tui')
    .map((entry) => `${entry.Usage} — ${entry.Description}`);
  if (name === '/mode' && ['chat', 'mission'].includes(action)) return { Mode: action.toUpperCase() };
  if (name === '/worktrees') return app.worktrees(action ?? current);
  if (name === '/logs') return (await app.missionStatus(action)).Tasks.map((task) =>
    ({ TaskID: task.TaskID, LogPath: task.LogPath, Status: task.Status }));
  if (name === '/status') return app.status();
  if (name === '/budget') return app.budgetStatus();
  if (name === '/preflight') return preflightCommand(app, input);
  if (name === '/pause') return { Stopped: await app.scheduler.stop(action) };
  if (name === '/resume' || name === '/retry') {
    const completion = name === '/retry' ? app.retry(action, rest[0], rest[1] ?? null) : app.resume(action);
    completion.catch(() => {});
    return { MissionID: action, Scheduled: true };
  }
  if (name === '/merge') return app.merge(action, rest[0]);
  if (name === '/history' && (!action || action === 'list')) return app.history(current).list();
  if (name === '/history' && action === 'search') return app.history(current).search(rest.join(' '));
  if (name === '/history' && action === 'show') return app.history(current).show(rest[0]);
  if (name === '/history' && action === 'reuse') {
    const created = await app.reuse(current, rest[0]);
    created.completion.catch(() => {});
    return { MissionID: created.MissionID, PromptID: created.PromptID };
  }
  if (name === '/council' && action === 'participants') return app.councilParticipants;
  if (name === '/council' && action === 'new') return app.council.prepare(input.replace(/^\s*\/council\s+new\s+/, ''),
    app.councilParticipants, { missionID: options.councilMissionID, projectID: current });
  if (name === '/council' && action === 'result') return app.council.result(rest[0]);
  if (name === '/council' && action === 'decide') return app.council.decide(rest[0], rest[1], rest.slice(2).join(' '));
  if (name === '/council' && !action) return { Participants: app.councilParticipants, RealStart: 'OWNER_APPROVAL_REQUIRED' };
  if (name === '/quit' || name === '/exit') return { Exit: true };

  const atomic = name === '/atomic';
  if (name?.startsWith('/') && !atomic) throw new Error(`Unknown command: ${name}`);
  const prompt = atomic ? input.trimStart().slice(name.length).trimStart() : input;
  if (atomic && !prompt.trim()) throw new Error('Usage: /atomic TASK');
  clearWishPreflight(app);
  const created = await app.submit(prompt, { ...options, ...(atomic ? { atomic: true, workers: 1 } : {}),
    projectID: options.projectID ?? current });
  created.completion.catch(() => {});
  return { MissionID: created.MissionID, PromptID: created.PromptID, ProjectID: created.ProjectID };
};

export const runMissionConsole = async (app, input = process.stdin, output = process.stdout) => {
  const terminal = createInterface({ input, terminal: false });
  const lines = terminal[Symbol.asyncIterator]();
  const write = (value) => output.write(stripVTControlCharacters(value));
  const show = (value) => write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
  let activeMission = null;
  let previousTree = '';
  let failedTasks = 0;
  let queuedTasks = 0;
  const header = async () => {
    const status = await app.status();
    return `Jinka project=${app.projects.current()?.ProjectID ?? 'none'} mission=${activeMission ?? 'none'} running=${status.ActiveMissions?.length ?? 0} workers=${status.ActiveWorkers ?? 0} queuedTasks=${queuedTasks} failedTasks=${failedTasks} > `;
  };
  if (input.isTTY) write(await header().catch(() => 'Jinka [controller offline] > '));
  const timer = input.isTTY ? setInterval(async () => {
    if (!activeMission) return;
    try {
      const status = await app.status();
      const ids = new Set([activeMission, ...(status.ActiveMissions ?? []), ...(status.QueuedMissions ?? [])]);
      const states = await Promise.all([...ids].map((id) => app.missionStatus(id)));
      queuedTasks = states.flatMap((state) => state.Tasks).filter((task) => task.Status === 'PLANNED').length;
      failedTasks = states.flatMap((state) => state.Tasks).filter((task) => ['FAILED', 'STUCK', 'LOOP_DETECTED'].includes(task.Status)).length;
      const tree = await app.missionTree(activeMission, { color: false, collapsed: view(app, activeMission) });
      if (tree !== previousTree) { previousTree = tree; write(`\n${tree}\n${await header()}`); }
    } catch (error) { write(`\nERROR: ${error.message}\n`); }
  }, 1000) : null;
  for await (const line of lines) {
    try {
      const result = await missionConsoleCommand(app, line);
      if (result.Exit) break;
      if (result.MissionID) activeMission = result.MissionID;
      if (line.startsWith('/tree ')) activeMission = line.trim().split(/\s+/)[1];
      show(result);
    } catch (error) { write(`ERROR: ${error.message}\n`); }
    if (input.isTTY) write(await header().catch(() => 'Jinka [controller offline] > '));
  }
  if (timer) clearInterval(timer);
  terminal.close();
};
