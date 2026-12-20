// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { activityTimestamp } from './activity-timestamp.js';
import { formatOutputEvent } from './mission-output-view.js';
import { fieldParts, plainText, separatorPart, statePart, textPart } from './mission-tui-theme.js';

const frames = Object.freeze(['◐', '◓', '◑', '◒']);
const activeStates = new Set(['RUNNING', 'CLAIMED', 'REVIEW', 'INTEGRATION', 'THINKING', 'TESTING', 'CODING']);
const completedStates = new Set(['SUCCESS', 'ACCEPTED']);
const statusMap = Object.freeze({
  SUCCESS: 'DONE', ACCEPTED: 'DONE', DONE: 'DONE',
  FAILED: 'FAILED', STUCK: 'FAILED', LOOP_DETECTED: 'FAILED',
  BLOCKED: 'BLOCKED', CANCELLED: 'BLOCKED', INTERRUPTED: 'WAITING',
  PLANNED: 'WAITING', QUEUED: 'WAITING', WAITING: 'WAITING', IDLE: 'WAITING',
  RUNNING: 'RUNNING', CLAIMED: 'RUNNING', REVIEW: 'RUNNING', INTEGRATION: 'RUNNING',
  THINKING: 'RUNNING', TESTING: 'RUNNING', CODING: 'RUNNING'
});

export const liveStatus = (status) => statusMap[String(status ?? '').toUpperCase()] ?? 'UNKNOWN';
const isActive = (status) => activeStates.has(String(status ?? '').toUpperCase());
const projected = (status, connected) => ({
  Status: connected ? isActive(status) ? 'RUNNING' : liveStatus(status) : 'UNKNOWN',
  Active: connected && isActive(status)
});
const elapsed = (start, end) => {
  if (!start) return null;
  const value = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(value)) return null;
  const seconds = Math.max(0, Math.floor(value / 1000));
  return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};
const bar = (done, total, width = 10) => {
  if (!Number.isInteger(done) || !Number.isInteger(total) || total <= 0) return null;
  const filled = Math.min(width, Math.round(width * done / total));
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${done}/${total}`;
};
const executionFields = (attempt) => ({
  Provider: attempt.Provider ?? null,
  ModelID: attempt.RuntimeModel ?? attempt.RequestedModel ?? null,
  Attempt: attempt.Attempt ?? null,
  Tools: attempt.Tools ?? attempt.ToolNames ?? [],
  ResourceUsage: attempt.ResourceUsage ?? attempt.Usage ?? null,
  Evidence: attempt.Evidence ?? attempt.ResultArtifacts ?? [],
  ResultSummary: attempt.ResultSummary ?? attempt.Summary ?? null,
  Error: attempt.Error ?? attempt.FailureReason ?? null
});
const attemptNode = (attempt, { parentID, now, role = 'WORKER', connected }) => {
  const status = String(attempt.Status ?? 'UNKNOWN').toUpperCase();
  return Object.freeze({
    ID: `execution:${attempt.ExecutionID ?? `${attempt.AgentID}:${attempt.StartedAt ?? 'unknown'}`}`,
    ParentID: parentID, Kind: 'execution', AgentID: attempt.AgentID ?? role,
    TaskID: attempt.TaskID ?? null, ExecutionID: attempt.ExecutionID ?? null,
    Role: attempt.Role ?? (role === 'SUPERVISOR' ? 'SUPERVISOR' : role),
    ...projected(status, connected), RawStatus: status,
    StartedAt: attempt.StartedAt ?? null, FinishedAt: attempt.FinishedAt ?? null,
    Started: elapsed(attempt.StartedAt, now), Connection: connected ? 'CONNECTED' : 'DISCONNECTED',
    Label: `${attempt.AgentID ?? role} ${attempt.Role ?? (role === 'SUPERVISOR' ? 'SUPERVISOR' : 'WORKER')}`,
    Detail: attempt.CurrentStep ?? attempt.Summary ?? attempt.FailureReason ?? null,
    ...executionFields(attempt)
  });
};

export const liveAgentNodes = ({ mission = null, now = new Date().toISOString(), connected = true } = {}) => {
  if (!mission?.MissionID) return Object.freeze([]);
  const rootID = `mission:${mission.MissionID}`;
  const rootStatus = String(mission.Status ?? 'UNKNOWN').toUpperCase();
  const tasks = mission.Tasks ?? [];
  const done = tasks.filter((task) => completedStates.has(String(task.Status).toUpperCase())).length;
  const progress = bar(done, tasks.length);
  const nodes = [Object.freeze({
    ID: rootID, ParentID: null, Kind: 'mission', AgentID: 'CONTROLLER', TaskID: null,
    ExecutionID: null, Role: 'CONTROLLER', ...projected(rootStatus, connected), RawStatus: rootStatus,
    StartedAt: mission.StartedAt ?? mission.CreatedAt ?? null, FinishedAt: mission.FinishedAt ?? null,
    Started: elapsed(mission.StartedAt ?? mission.CreatedAt, now), Progress: progress,
    Connection: connected ? 'CONNECTED' : 'DISCONNECTED', Label: `Controller ${mission.MissionID}`,
    Detail: connected ? tasks.length ? `${done}/${tasks.length} tasks verified` : 'No task denominator yet' :
      'CONTROLLER_DISCONNECTED; snapshot may be stale'
  })];
  for (const attempt of mission.SupervisorExecutions ?? []) {
    const node = attemptNode(attempt, { parentID: rootID, now, role: 'SUPERVISOR', connected });
    nodes.push(Object.freeze({ ...node, Label: `${attempt.AgentID ?? 'SUPERVISOR'} ${attempt.Phase ?? 'SUPERVISOR'}` }));
  }
  const taskIDs = new Set(tasks.map((task) => task.TaskID));
  for (const task of tasks) {
    const taskStatus = String(task.Status ?? 'UNKNOWN').toUpperCase();
    const childTasks = tasks.filter((item) => item.ParentTaskID === task.TaskID);
    const childDone = childTasks.filter((item) => completedStates.has(String(item.Status).toUpperCase())).length;
    const taskProgress = childTasks.length ? bar(childDone, childTasks.length) : null;
    const parentID = task.ParentTaskID && taskIDs.has(task.ParentTaskID) ? `task:${task.ParentTaskID}` : rootID;
    const dependencies = (task.Dependencies ?? []).filter((id) => taskIDs.has(id));
    const blockedBy = dependencies.filter((id) => !completedStates.has(String(
      tasks.find((item) => item.TaskID === id)?.Status ?? '').toUpperCase()));
    const blockingReason = task.BlockingReason ?? task.FailureReason ??
      (blockedBy.length ? `WAITING_FOR:${blockedBy.join(',')}` : null);
    nodes.push(Object.freeze({
      ID: `task:${task.TaskID}`, ParentID: parentID, Kind: 'task', AgentID: task.WorkerID ?? task.AssignedProfileID ?? 'unassigned',
      TaskID: task.TaskID, ExecutionID: task.ExecutionID ?? null, Role: 'WORKER',
      ...projected(taskStatus, connected), RawStatus: taskStatus,
      StartedAt: task.StartedAt ?? null, FinishedAt: task.FinishedAt ?? null,
      Started: elapsed(task.StartedAt, task.FinishedAt ?? now), Progress: taskProgress,
      Connection: connected ? 'CONNECTED' : 'DISCONNECTED',
      Label: `${task.WorkerID ?? task.AssignedProfileID ?? 'unassigned'} ${task.TaskID}`,
      Detail: task.CurrentStep ?? task.Summary ?? blockingReason ?? task.Title ?? null,
      Dependencies: Object.freeze(dependencies), BlockedBy: Object.freeze(blockedBy), BlockingReason: blockingReason,
      ...executionFields(task)
    }));
    const attempts = task.Attempts ?? [];
    const workerIDs = [...new Set([task.WorkerID, ...attempts.map((attempt) => attempt.AgentID)].filter(Boolean))];
    for (const workerID of workerIDs) {
      const workerAttempts = attempts.filter((attempt) => (attempt.AgentID ?? task.WorkerID) === workerID);
      const latest = workerAttempts.at(-1);
      const workerStatus = String(latest?.Status ?? taskStatus).toUpperCase();
      const workerNodeID = `worker:${task.TaskID}:${workerID}`;
      nodes.push(Object.freeze({
        ID: workerNodeID, ParentID: `task:${task.TaskID}`, Kind: 'worker', AgentID: workerID,
        TaskID: task.TaskID, ExecutionID: latest?.ExecutionID ?? null, Role: 'WORKER',
        ...projected(workerStatus, connected), RawStatus: workerStatus,
        StartedAt: latest?.StartedAt ?? task.StartedAt ?? null, FinishedAt: latest?.FinishedAt ?? task.FinishedAt ?? null,
        Started: elapsed(latest?.StartedAt ?? task.StartedAt, latest?.FinishedAt ?? now),
        Connection: connected ? 'CONNECTED' : 'DISCONNECTED', Label: `${workerID} WORKER`,
        Detail: latest?.CurrentStep ?? latest?.FailureReason ?? blockingReason ??
          (workerAttempts.length > 1 ? `${workerAttempts.length} recorded attempts` : 'Recorded assignment'),
        AttemptCount: workerAttempts.length, ...executionFields(latest ?? task)
      }));
      for (const attempt of workerAttempts) nodes.push(attemptNode({ ...attempt, TaskID: task.TaskID }, {
        parentID: workerNodeID, now, role: 'WORKER', connected }));
    }
  }
  return Object.freeze(nodes);
};

const statusTone = (status) => ({ DONE: 'success', RUNNING: 'warning', WAITING: 'warning',
  BLOCKED: 'error', FAILED: 'error', UNKNOWN: 'muted' })[status] ?? 'value';
const icon = (node, spinner) => node.Active ? frames[Math.abs(spinner) % frames.length] :
  node.Status === 'FAILED' || node.Status === 'BLOCKED' ? '✕' :
    node.Status === 'WAITING' ? '○' : node.Kind === 'mission' ? '◆' :
      node.Kind === 'execution' && node.Role === 'SUPERVISOR' ? '◈' : '◇';
const nodeParts = (node, spinner) => [
  statePart(icon(node, spinner), statusTone(node.Status)), textPart(' '),
  textPart(node.Label, node.Kind === 'mission' ? 'bright' : 'value'), separatorPart('  '),
  statePart(node.Status, statusTone(node.Status)),
  ...(node.Started ? [textPart(`  ${node.Started}`, 'muted')] : []),
  ...(node.Progress ? [separatorPart('  '), textPart(node.Progress, 'muted')] : []),
  ...(node.Dependencies?.length ? [separatorPart('  '), textPart(`deps:${node.Dependencies.join(',')}`, 'muted')] : []),
  ...(node.BlockingReason ? [separatorPart('  '), statePart(node.BlockingReason, 'BLOCKED')] : []),
  ...(node.Kind === 'mission' && node.Connection === 'DISCONNECTED' ?
    [separatorPart('  '), statePart('CONTROLLER_DISCONNECTED', 'UNKNOWN')] : [])
];

export const liveAgentTree = ({ mission = null, now = new Date().toISOString(), spinner = 0,
  collapsed = new Set(), connected = true } = {}) => {
  const nodes = liveAgentNodes({ mission, now, connected });
  if (!nodes.length) return Object.freeze({ Nodes: nodes, Rows: [], Plain: 'No live agent records.' });
  const children = new Map();
  for (const node of nodes) children.set(node.ParentID, [...(children.get(node.ParentID) ?? []), node]);
  const rows = [];
  const root = nodes[0];
  rows.push({ Node: root, Parts: nodeParts(root, spinner) });
  const visit = (parentID, prefix = '') => {
    const entries = children.get(parentID) ?? [];
    entries.forEach((node, index) => {
      const last = index === entries.length - 1;
      const marker = children.has(node.ID) ? `${last ? '└' : '├'}─${collapsed.has(node.ID) ? '▸' : '▾'}` : last ? '└─' : '├─';
      rows.push({ Node: node, Parts: [textPart(prefix + marker + ' '), ...nodeParts(node, spinner)] });
      if (children.has(node.ID) && !collapsed.has(node.ID)) visit(node.ID, `${prefix}${last ? '   ' : '│  '}`);
    });
  };
  visit(root.ID);
  return Object.freeze({ Nodes: nodes, Rows: rows, Plain: rows.map((row) => plainText(row.Parts)).join('\n') });
};

export const liveAgentTreeLines = ({ formatParts = plainText, ...options } = {}) => {
  const tree = liveAgentTree(options);
  return tree.Rows.map((row) => formatParts(row.Parts));
};

const eventKey = (event) => event.Sequence ?? event.EventID ??
  `${event.Timestamp ?? 'unknown'}:${event.ExecutionID ?? ''}:${event.EventType ?? ''}:${JSON.stringify(event.Payload ?? null)}`;
const uniqueEvents = (events) => {
  const seen = new Set();
  return events.filter((event) => {
    const key = eventKey(event);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
export const liveAgentActivity = ({ formatParts = plainText, events = [], ...options } = {}) => {
  const tree = liveAgentTree(options);
  if (!tree.Nodes.length) return [formatParts([textPart('No live agent records.')])];
  const root = tree.Nodes[0];
  const logical = new Map();
  for (const node of tree.Nodes.slice(1)) {
    const key = `${node.AgentID ?? 'unknown'}\0${node.TaskID ?? node.Role}`;
    if (!logical.has(key) || node.Kind === 'execution') logical.set(key, node);
  }
  const nodes = [...logical.values()];
  const counts = nodes.reduce((map, node) => {
    map[node.Status] = (map[node.Status] ?? 0) + 1;
    return map;
  }, { RUNNING: 0, WAITING: 0, DONE: 0, BLOCKED: 0, FAILED: 0, UNKNOWN: 0 });
  const active = nodes.filter((node) => node.Active);
  const problem = nodes.filter((node) => ['FAILED', 'BLOCKED'].includes(node.Status));
  const lanes = tree.Nodes.filter((node) => node.Kind === 'execution')
    .sort((a, b) => Date.parse(a.StartedAt ?? 0) - Date.parse(b.StartedAt ?? 0));
  const ordered = uniqueEvents(events);
  if (ordered.every(event => Number.isSafeInteger(event.Sequence))) ordered.sort((a, b) => a.Sequence - b.Sequence);
  const timeline = ordered.slice(-20);
  return [
    formatParts(fieldParts('Activity', [statePart(`running ${counts.RUNNING}`, 'RUNNING'), separatorPart(' · '),
      textPart(`waiting ${counts.WAITING}`), separatorPart(' · '), statePart(`done ${counts.DONE}`, 'DONE'),
      separatorPart(' · '), statePart(`blocked ${counts.BLOCKED}`, 'BLOCKED'), separatorPart(' · '),
      statePart(`failed ${counts.FAILED}`, 'FAILED')], ': ')),
    formatParts(fieldParts('Controller', statePart(root.Connection, root.Connection === 'CONNECTED' ? 'DONE' : 'UNKNOWN'), ': ')),
    ...(root.Progress ? [formatParts(fieldParts('Verified tasks', textPart(root.Progress), ': '))] : []),
    formatParts(fieldParts('Measured', statePart(root.Progress ? 'task-count denominator only' : 'NO_DENOMINATOR'), ': ')),
    '', formatParts([textPart('PARALLEL LANES / RECORDED EXECUTIONS', 'label')]),
    ...(lanes.length ? lanes.map((node) => formatParts([textPart(`${node.AgentID} ${node.TaskID ?? node.Role} `),
      statePart(node.Status, statusTone(node.Status)), textPart(` ${activityTimestamp(node.StartedAt, options.timeZone)} → ${node.FinishedAt ? activityTimestamp(node.FinishedAt, options.timeZone) : 'ACTIVE'}`)])) :
      [formatParts([statePart('No recorded executions.', 'WAITING')])]),
    ...(active.length ? ['', formatParts([textPart('ACTIVE', 'label')]), ...active.map((node) =>
      formatParts(nodeParts(node, options.spinner ?? 0)))] : [formatParts([statePart('No active agents.', 'WAITING')])]),
    ...(problem.length ? ['', formatParts([textPart('ATTENTION', 'label')]), ...problem.map((node) =>
      formatParts([statePart(icon(node, options.spinner ?? 0), statusTone(node.Status)), textPart(` ${node.Label} `),
        statePart(node.BlockingReason ?? node.Detail ?? node.Status, statusTone(node.Status))]))] : []),
    '', formatParts([textPart('TIMELINE / DEDUPLICATED JOURNAL EVENTS', 'label')]),
    ...(timeline.length ? timeline.map((event) => formatParts([textPart(formatOutputEvent(event, options.timeZone))])) :
      [formatParts([statePart('No journal events in this view.', 'WAITING')])])
  ];
};

const shown = (value) => value === null || value === undefined || value === '' || Array.isArray(value) && !value.length ?
  'UNKNOWN' : typeof value === 'string' ? value : JSON.stringify(value);
export const liveAgentDetails = (node, { formatParts = plainText, events = [], timeZone } = {}) => {
  if (!node) return [formatParts([textPart('Select a recorded Worker or execution.')])];
  const related = uniqueEvents(events.filter((event) =>
    node.ExecutionID && event.ExecutionID === node.ExecutionID || node.TaskID && event.TaskID === node.TaskID ||
    node.AgentID && event.AgentID?.toUpperCase() === String(node.AgentID).toUpperCase())).slice(-8);
  const field = (label, value) => formatParts(fieldParts(label, statePart(shown(value)), ': '));
  return [
    field('Agent', node.AgentID), field('Role', node.Role),
    formatParts(fieldParts('Status', statePart(node.Status, statusTone(node.Status)), ': ')),
    field('TaskID', node.TaskID), field('ExecutionID', node.ExecutionID), field('Attempt', node.Attempt),
    field('Elapsed', node.Started), field('Provider', node.Provider), field('ModelID', node.ModelID),
    field('Dependencies', node.Dependencies), field('Blocked by', node.BlockedBy), field('Blocking reason', node.BlockingReason),
    field('Current detail', node.Detail), field('Tools', node.Tools), field('Resource usage', node.ResourceUsage),
    field('Error', node.Error), field('Result', node.ResultSummary), field('Evidence', node.Evidence),
    formatParts([textPart('RECENT EVENTS', 'label')]),
    ...(related.length ? related.map((event) => formatParts([textPart(formatOutputEvent(event, timeZone))])) :
      [formatParts([statePart('No matching journal events.', 'WAITING')])])
  ];
};
