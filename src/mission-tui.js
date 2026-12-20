// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { terminalCapabilities } from './platform/terminal.js';
import { runMissionConsole } from './mission-console.js';
import { runProfessionalTui } from './mission-tui-ui.js';

export const missionScreens = ['Projects', 'Missions', 'Mission Tree', 'AI Team', 'Worktrees', 'Council', 'Logs', 'Integration'];
const rows = (title, values) => [`Jinka V1.1 — ${title}`, '', ...values];
const string = (value) => typeof value === 'string' ? value : JSON.stringify(value);

export const missionTuiView = async (app, screen, { MissionID = null, CouncilID = null, TaskID = null } = {}) => {
  const projectID = app.projects.current()?.ProjectID;
  if (screen === 'Projects') return rows(screen, (await app.projects.list()).map((project) =>
    `${project.ProjectID === projectID ? '●' : ' '} ${project.ProjectID}  ${project.DisplayName}  ${project.Enabled ? 'enabled' : 'disabled'}`));
  if (screen === 'Missions') {
    const state = await app.status();
    return rows(screen, [`Running: ${(state.ActiveMissions ?? []).join(', ') || 'none'}`,
      `Queued: ${(state.QueuedMissions ?? []).join(', ') || 'none'}`,
      ...((state.FinishedMissions ?? []).map((item) => `${item.MissionID}  ${item.status}`))]);
  }
  if (screen === 'Mission Tree') {
    if (!MissionID) return rows(screen, ['Select a mission with /tree MISSION_ID']);
    const tree = await app.missionTree(MissionID, { color: false });
    if (!TaskID) return rows(screen, tree.split('\n'));
    const task = (await app.missionStatus(MissionID)).Tasks.find((entry) => entry.TaskID === TaskID);
    return rows(screen, [...tree.split('\n'), '', `Node ${TaskID}:`, ...(task ? [
      `Status: ${task.Status}`, `Profile: ${task.AssignedProfileID ?? 'none'}`,
      `Step: ${task.CurrentStep ?? 'none'}`, `Failure: ${task.FailureReason ?? 'none'}`,
      `Log: ${task.LogPath ?? 'none'}`, `Dependencies: ${task.Dependencies.join(', ') || 'none'}`
    ] : ['Node unavailable'])]);
  }
  if (screen === 'AI Team' || screen === 'Agents' || screen === 'Models') return rows('AI Team', (await app.agents()).map((agent) =>
    `${agent.ProfileID}  ${agent.Runtime}  ${agent.ModelID}  ${agent.Tier}`));
  if (screen === 'Worktrees') return rows(screen, projectID ? (await app.worktrees(projectID)).map(string) : ['Select a project']);
  if (screen === 'Council') {
    if (!CouncilID) return rows(screen, ['Use /council new QUESTION or /council result COUNCIL_ID',
      ...app.councilParticipants.map((participant) => `${participant.ID}: ${participant.Role} — ${participant.ProfileID}`)]);
    const result = await app.council.result(CouncilID);
    return rows(screen, [`Council: ${CouncilID}`, `Question: ${result.Question}`, `Status: ${result.Status}`,
      `Round: ${result.CurrentRound}`, `Participants: ${result.Participants.map((item) => `${item.ID}/${item.Role}`).join(', ')}`,
      'Round 1:', ...result.Round1.map((item) => `${item.ParticipantID}: ${item.Content ?? item.FailureReason}`),
      'Round 2:', ...result.Round2.map((item) => `${item.ParticipantID}: ${item.Content ?? item.FailureReason}`),
      'Synthesis:', ...(result.Synthesis ?? 'pending').split('\n'), `Decision: ${result.Decision}`]);
  }
  if (screen === 'Logs') {
    if (!MissionID) return rows(screen, ['Select a mission with /tree MISSION_ID']);
    return rows(screen, (await app.missionStatus(MissionID)).Tasks.map((task) =>
      `${task.TaskID}  ${task.Status}  ${task.LogPath ?? 'no log'}  ${task.FailureReason ?? ''}`));
  }
  if (screen === 'Integration') {
    if (!MissionID) return rows(screen, ['Select a mission with /tree MISSION_ID']);
    return rows(screen, (await app.missionStatus(MissionID)).Tasks.filter((task) => task.Kind === 'integration').map((task) =>
      `${task.TaskID}  ${task.Status}  ${task.GitBranch ?? 'no branch'}  ${task.FailureReason ?? ''}`));
  }
  throw new Error(`Unknown TUI screen: ${screen}`);
};

export const runMissionTui = async (app, input = process.stdin, output = process.stdout, options = {}) => {
  const terminal = terminalCapabilities({ stream: output, env: options.env ?? process.env });
  if (options.noColor || !input.isTTY || !terminal.ansi) {
    if (options.onboarding) throw new Error('Project onboarding requires an interactive terminal');
    return runMissionConsole(app, input, output);
  }
  return runProfessionalTui(app, input, output, options);
};
