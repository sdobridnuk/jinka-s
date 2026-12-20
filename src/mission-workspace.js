// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { agentExecutionDetails, executionAttempts } from './mission-agent-tree.js';
import { dataFlowLines, missionDataFlow } from './mission-data-flow.js';
import { liveAgentActivity, liveAgentDetails, liveAgentTree } from './mission-live-tree.js';
import { missionReport } from './mission-report.js';
import { activityText } from './mission-activity.js';
import { formatOutputEvent } from './mission-output-view.js';
import { qualityTacticLines, recommendQualityTactics } from './mission-quality-tactics.js';
import { ACTIVE_STATUSES, TERMINAL_STATUSES, formatDuration } from './mission-duration.js';
import { fieldParts, plainText, separatorPart, statePart, textPart } from './mission-tui-theme.js';

const frozen = (mission, status) => TERMINAL_STATUSES.has(mission?.Status) && ACTIVE_STATUSES.has(status) ? 'INTERRUPTED' : status;

const elapsed = (state, now) => formatDuration(state, now);
const group = (state, status) => status.ActiveMissions?.includes(state.MissionID) ? 'ACTIVE' :
  status.QueuedMissions?.includes(state.MissionID) ? 'QUEUED' :
    state.Status === 'SUCCESS' ? 'COMPLETED' : state.Status === 'FAILED' ? 'FAILED' :
      ['STUCK', 'PAUSED', 'PAUSING', 'RECOVERY_REQUIRED', 'INTERRUPTED'].includes(state.Status) ? 'INTERRUPTED' : 'QUEUED';
const executionIcon = (status) => ({ RUNNING: '◐', SUCCESS: '●', FAILED: '✕', STUCK: '!',
  BLOCKED: '⊘', INTERRUPTED: '◇', WAITING: '◌', PLANNED: '○' })[status] ?? '○';

export const currentMissionTree = ({ projects = [], states = new Map(), status = {}, projectID = null,
  missionID = null, worktrees = [], collapsed = new Set(), now = new Date().toISOString() } = {}) => {
  const entries = [{ type: 'section', id: 'projects', label: 'PROJECTS' }];
  if (!collapsed.has('projects')) for (const project of projects) {
    const active = project.ProjectID === projectID;
    const parts = [textPart('  '), textPart(active ? '●' : '○', active ? 'focus' : 'muted'),
      textPart(' '), textPart(project.DisplayName)];
    entries.push({ type: 'project', id: project.ProjectID, label: plainText(parts), Parts: parts });
  }
  entries.push({ type: 'section', id: 'missions', label: 'MISSIONS' });
  if (!collapsed.has('missions')) {
    const values = states instanceof Map ? [...states.values()] : [...states];
    for (const stateName of ['ACTIVE', 'QUEUED', 'COMPLETED', 'FAILED', 'INTERRUPTED']) {
      entries.push({ type: 'section', id: `missions:${stateName}`, label: `  ${stateName}`, Parts: [textPart('  '), statePart(stateName)] });
      if (collapsed.has(`missions:${stateName}`)) continue;
      for (const state of values.filter((item) => item.ProjectID === projectID && group(item, status) === stateName)) {
        const done = state.Tasks?.filter((task) => task.Status === 'SUCCESS').length ?? 0;
        entries.push({ type: 'mission', id: state.MissionID, label:
          `    ${state.MissionID === missionID ? '▸' : ' '} ${state.MissionID} ${elapsed(state, now)} ${done}/${state.Tasks?.length ?? 0}` });
      }
    }
  }
  entries.push({ type: 'section', id: 'agents', label: 'AGENT TREE' });
  if (!collapsed.has('agents')) {
    const candidate = states instanceof Map ? states.get(missionID) : [...states].find((item) => item.MissionID === missionID);
    const selected = candidate?.ProjectID === projectID ? candidate : null;
    const executions = executionAttempts(selected)
      .filter((item) => item.ExecutionID && item.StartedAt)
      .sort((a, b) => Date.parse(a.StartedAt) - Date.parse(b.StartedAt));
    const byAgent = new Map(executions.map((item) => [item.AgentID, item]));
    const depth = (item, seen = new Set()) => {
      if (!item.ParentAgentID || seen.has(item.ParentAgentID)) return 0;
      const parent = byAgent.get(item.ParentAgentID);
      return parent ? 1 + depth(parent, new Set([...seen, item.AgentID])) : 0;
    };
    for (const item of executions) {
      const parts = [textPart('  '.repeat(1 + depth(item))), statePart(executionIcon(item.Status), item.Status),
        textPart(' '), textPart(item.AgentID, 'identifier'), textPart(` ${item.Role} `, 'label'), statePart(item.Status), textPart(` ${elapsed({
          Status: frozen(selected, item.Status), StartedAt: item.StartedAt, FinishedAt: item.FinishedAt }, now)}`)];
      entries.push({ type: 'execution', id: item.ExecutionID, agentID: item.AgentID, missionID,
        label: plainText(parts), Parts: parts });
    }
  }
  entries.push({ type: 'section', id: 'worktrees', label: 'WORKTREES' });
  if (!collapsed.has('worktrees')) for (const tree of worktrees.filter((item) =>
    (item.MissionID ?? item.missionID) === missionID &&
    (states instanceof Map ? states.get(missionID) : [...states].find((state) => state.MissionID === missionID))?.ProjectID === projectID)) {
    const taskID = tree.TaskID ?? tree.taskID;
    const selected = (states instanceof Map ? states.get(missionID) : [...states].find((item) => item.MissionID === missionID))
      ?.Tasks?.find((item) => item.TaskID === taskID);
    const workerID = selected?.WorkerID ?? tree.WorkerID;
    const parts = [textPart(`  ${taskID ?? 'task?'} `),
      workerID ? textPart(workerID, 'identifier') : statePart('worker?', 'UNKNOWN'),
      textPart(` ${tree.branch ?? tree.Branch ?? 'branch?'} `), statePart(selected?.Status ?? tree.Status ?? 'UNKNOWN')];
    entries.push({ type: 'worktree', id: taskID, label: plainText(parts), Parts: parts });
  }
  return entries;
};

export const missionWorkspaceDetails = ({ mission, project, originalPrompt, tab = 'OVERVIEW', profiles = [],
  events = [], messages = [], diff = null, selectedExecution = 0, spinner = 0, collapsed = new Set(), connected = true,
  now = new Date().toISOString(), timeZone, formatParts = plainText } = {}) => {
  const plain = (value) => formatParts([textPart(value)]);
  if (!mission) return [plain('Select a mission in CURRENT MISSION.')];
  const tasks = mission.Tasks ?? [];
  if (tab === 'RESULT' && TERMINAL_STATUSES.has(mission.Status)) {
    const checks = new Map(events.filter(event => event.EventType === 'TEST_COMPLETED' && Number.isInteger(event.ExitCode ?? event.Payload?.exitCode))
      .map(event => [event.Sequence, event.ExitCode ?? event.Payload.exitCode]));
    const report = missionReport({...mission, OriginalPrompt:mission.OriginalPrompt ?? originalPrompt}, checks);
    report.push(['MissionID',mission.MissionID]);
    return report.map(([label,value]) => formatParts(fieldParts(label,
      label === 'MISSION' ? String(value).split(/\r?\n/u).map(activityText).join('\n') : activityText(value),'  ')));
  }
  const supervisor = mission.SupervisorProfile ?? mission.SupervisorExecutions?.at(-1)?.RequestedModel ?? 'UNKNOWN';
  const integration = tasks.filter((task) => task.Kind === 'integration');
  const integrationStatus = integration.length ? integration.flatMap((task, index) =>
    [...(index ? [separatorPart(', ')] : []), statePart(task.Status)]) : [textPart('N/A')];
  const fields = (...items) => formatParts(items.flatMap(([label, value], index) =>
    [...(index ? [textPart('  ')] : []), ...fieldParts(label, value, ': ')]));
  const taskLine = (task, detail) => formatParts([textPart(`${task.TaskID}  `), statePart(task.Status), textPart(`  ${detail}`)]);
  const quality = recommendQualityTactics({ wish: mission.Wish ?? originalPrompt ?? '',
    paths: tasks.flatMap((task) => task.SourcePaths ?? []) });
  const qualityLines = tab === 'OVERVIEW' ? qualityTacticLines(quality, { formatParts }) : [];
  const lines = [
    fields(['MissionID', mission.MissionID], ['Status', [statePart(mission.Status),
      textPart(project && mission.ProjectID && mission.ProjectID !== project.ProjectID ? `  (other project: ${mission.ProjectID})` : '')]]),
    fields(['Created', statePart(mission.CreatedAt ?? 'UNKNOWN')], ['Started', statePart(mission.StartedAt ?? 'UNKNOWN')],
      ['Finished', statePart(mission.FinishedAt ?? (ACTIVE_STATUSES.has(mission.Status) ? 'N/A' : 'UNKNOWN'))],
      ['Duration', statePart(elapsed(mission, now))]),
    fields(['Supervisor', supervisor === 'UNKNOWN' ? statePart(supervisor) : textPart(supervisor, 'identifier')],
      ['Workers', new Set(tasks.map((task) => task.WorkerID).filter(Boolean)).size], ['Tasks', tasks.length]),
    fields(['Integration', integrationStatus], ['Branch', statePart(mission.IntegrationBranch ?? (integration.length ? 'UNKNOWN' : 'N/A'))],
      ['Worktrees', new Set(tasks.map((task) => task.GitWorktree).filter(Boolean)).size]),
    ...(tab === 'OVERVIEW' ? ['', plain('DATA FLOW / PRIVACY'),
      ...dataFlowLines(missionDataFlow({ mission, profiles }), { formatParts })] : []),
    ...(qualityLines.length ? ['', plain('QUALITY CHECKS (ADVISORY)'), ...qualityLines] : []),
    '', plain('ORIGINAL MISSION PROMPT'), plain(originalPrompt ?? 'ORIGINAL PROMPT NOT AVAILABLE'), '',
    plain(`DETAILS  [${tab}]  OUTPUT · TASK TREE · RESULT · DIFF · LOGS · ARTIFACTS · ACTIVITY · AGENT TREE · DETAILS`), ''
  ];
  if (tab === 'OUTPUT') {
    lines.push(...(events.length ? events.map((event) => plain(formatOutputEvent(event, timeZone))) : ['No agent output yet.']));
    if (messages.length) lines.push('', 'AGENT INBOX', ...messages.map((message) =>
      formatParts([textPart(`${message.CreatedAt} `), textPart('OWNER', 'label'), separatorPart(' → '),
        textPart(message.AgentID, 'identifier'), textPart(' '),
        statePart(message.DeliveryStatus === 'QUEUED' ? 'WAITING_FOR_AGENT' : message.DeliveryStatus), textPart(`  ${message.MessageText}`)])));
  }
  else if (tab === 'TASK TREE') lines.push(...tasks.map((task) => taskLine(task, task.Title)));
  else if (tab === 'RESULT') lines.push(...(tasks.length ? tasks.map((task) =>
    taskLine(task, task.Summary ?? task.FailureReason ?? 'No result recorded yet.')) : ['No task results recorded yet.']));
  else if (tab === 'ACTIVITY') {
    lines.push(plain('LIVE ACTIVITY / MEASURED PROGRESS'),
      ...liveAgentActivity({ mission, events, now, spinner, collapsed, connected, formatParts, timeZone }));
  }
  else if (tab === 'DETAILS') {
    const tree = liveAgentTree({ mission, now, spinner, collapsed, connected });
    const pickedAttempt = executionAttempts(mission)[selectedExecution];
    const pickedNode = pickedAttempt ? tree.Nodes.find((node) => node.ExecutionID === pickedAttempt.ExecutionID) : null;
    lines.push(plain('WORKER / EXECUTION DETAILS'));
    if (pickedNode) lines.push(...liveAgentDetails(pickedNode, { events, formatParts, timeZone }));
    else lines.push(plain('Select a recorded Worker or execution in AGENT TREE.'));
  }
  else if (tab === 'AGENT TREE') {
    const tree = liveAgentTree({ mission, now, spinner, collapsed, connected, formatParts });
    const attempts = executionAttempts(mission);
    const pickedAttempt = attempts[selectedExecution];
    const pickedNode = pickedAttempt ? tree.Nodes.find((node) => node.ExecutionID === pickedAttempt.ExecutionID) ??
      tree.Nodes.find((node) => node.AgentID === pickedAttempt.AgentID &&
        (node.TaskID ?? null) === (pickedAttempt.TaskID ?? null)) : null;
    lines.push(plain('LIVE CONTROLLER → WORKERS'));
    if (pickedAttempt) lines.push(`▶ ${agentExecutionDetails(pickedAttempt,
      { now: Date.parse(now), compact: true, formatParts })}`);
    lines.push(...tree.Rows.map((row) => formatParts(row.Parts)));
    if (!tree.Nodes.length) lines.push('No agent executions yet.');
    if (pickedNode) lines.push('', ...liveAgentDetails(pickedNode, { events, formatParts, timeZone }));
    else if (pickedAttempt) lines.push('', ...agentExecutionDetails(pickedAttempt, { now: Date.parse(now), formatParts }));
  }
  else if (tab === 'LOGS') lines.push(...tasks.map((task) => plain(`${task.TaskID}  ${task.LogPath ?? 'no log'}`)));
  else if (tab === 'ARTIFACTS') lines.push(...tasks.flatMap((task) => (task.ResultArtifacts ?? []).map((item) => plain(`${task.TaskID}: ${item}`))));
  else if (tab === 'INTEGRATION') lines.push(...integration.map((task) => taskLine(task, task.GitBranch ?? 'no branch')));
  else if (tab === 'DIFF') lines.push(...(diff ?? ['Select a task worktree to inspect its diff.']).map(plain));
  else lines.push(...tasks.map((task) => taskLine(task, task.Summary ?? task.CurrentStep ?? '')));
  return lines;
};
