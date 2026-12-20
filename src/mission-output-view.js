// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { missionActivity } from './mission-activity.js';

export const outputAgents = (events, tasks = [], supervisorAttempts = []) => {
  const byID = new Map();
  for (const event of events) {
    if (event.Provenance === 'owner') continue;
    const id = event.AgentID?.toUpperCase() ?? (event.Provider === 'supervisor' ? 'SUPERVISOR' :
      event.WorkerID === null || event.WorkerID === undefined ?
        `AGENT-${event.ExecutionID}` : `WORKER-${event.WorkerID}`);
    const prior = byID.get(id);
    const task = tasks.find((item) => item.TaskID === event.TaskID);
    const execution = supervisorAttempts.find((item) => item.ExecutionID === event.ExecutionID);
    byID.set(id, { ID: id, Role: event.Role ?? (id === 'SUPERVISOR' ? 'SUPERVISOR' : 'WORKER'),
      Provider: event.Provider, Model: event.RuntimeModel ?? event.RequestedModel,
      ProfileID: event.ProfileID, TaskID: event.TaskID, ExecutionID: event.ExecutionID,
      Status: execution?.Status ?? task?.Status ?? (event.EventType === 'PROCESS_EXITED' ?
        event.Payload?.exitCode === 0 ? 'SUCCESS' : 'FAILED' : 'RUNNING'),
      StartedAt: prior?.StartedAt ?? event.Timestamp, LastEventAt: event.Timestamp,
      FirstSequence: prior?.FirstSequence ?? event.Sequence });
  }
  for (const attempt of [...supervisorAttempts, ...tasks.flatMap((task) => task.Attempts ?? [])]) {
    if (!attempt.StartedAt) continue;
    const id = attempt.Role === 'SUPERVISOR' ? 'SUPERVISOR' : attempt.AgentID?.toUpperCase();
    if (!id) continue;
    const prior = byID.get(id);
    if (prior?.StartedAt && Date.parse(prior.StartedAt) > Date.parse(attempt.StartedAt)) continue;
    byID.set(id, { ...prior, ID: id, Role: attempt.Role ?? prior?.Role ?? 'WORKER',
      Provider: attempt.Provider ?? prior?.Provider ?? 'UNKNOWN',
      Model: attempt.RequestedModel ?? prior?.Model ?? 'UNKNOWN',
      ProfileID: attempt.ProfileID ?? prior?.ProfileID ?? null,
      TaskID: attempt.TaskID ?? prior?.TaskID ?? null,
      ExecutionID: attempt.ExecutionID, Status: attempt.Status,
      StartedAt: attempt.StartedAt, LastEventAt: prior?.LastEventAt ?? null,
      FirstSequence: prior?.FirstSequence ?? Number.MAX_SAFE_INTEGER });
  }
  return [...byID.values()].sort((a, b) => Date.parse(a.StartedAt) - Date.parse(b.StartedAt) ||
    a.FirstSequence - b.FirstSequence);
};

export const cycleOutputAgent = (agents, selected, delta) => {
  const active = agents.filter((agent) => agent.Status === 'RUNNING');
  if (!active.length) return selected;
  const at = active.findIndex((agent) => agent.ID === selected);
  if (at < 0) return active[delta < 0 ? active.length - 1 : 0].ID;
  return active[(at + (delta < 0 ? active.length - 1 : 1)) % active.length].ID;
};

export const outputForAgent = (events, selected) => selected === 'ALL' ? events : events.filter((event) =>
  event.AgentID?.toUpperCase() === selected || selected === `WORKER-${event.WorkerID}` || selected === 'SUPERVISOR' &&
    (event.AgentID?.toUpperCase() === 'SUPERVISOR' || event.Provider === 'supervisor') ||
  event.Provenance === 'owner' && event.Payload?.AgentID?.toUpperCase() === selected);

export const formatOutputEvent = (event, timeZone) => {
  const detail = missionActivity(event, [], timeZone);
  const icon = ({ AGENT_MESSAGE: '●', FINAL_RESPONSE: '◆', TOOL_STARTED: '▶',
    TOOL_COMPLETED: '✓', FILE_READ: '↳', FILE_CHANGED: '✎', COMMAND_EXECUTION: '$',
    TEST_STARTED: '▷', TEST_COMPLETED: '✓', WARNING: '!', ERROR: '✕',
    OWNER_MESSAGE: '→', OWNER_MESSAGE_DELIVERED: '✓' })[event.EventType] ?? '·';
  return detail.timestamp + ' [' + detail.actor + '] ' + icon + ' ' + event.EventType + '  ' +
    [detail.target, detail.result].filter(Boolean).join(' · ');
};

export const selectOutputAgent = (agents, input) => {
  const target = input.toUpperCase();
  if (target === 'ALL') return 'ALL';
  if (agents.some((agent) => agent.ID === target)) return target;
  throw new Error(`Unknown agent: ${input}. Available: ${agents.map((agent) => agent.ID).join(', ') || 'none'}`);
};
