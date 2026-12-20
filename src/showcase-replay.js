// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { boundPlanSupervisor } from './screenplay-plan-provenance.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { scenarioByID, scenarios } from './showcase-catalog.js';

export async function recordingFor(story, options) {
  const candidates = story ? [story] : scenarios();
  for (const candidate of candidates) {
    const expected = candidate.RecordingSHA256;
    if (!expected) continue;
    const url = new URL('../runtime/showcase/' + candidate.FallbackRecording + '/timeline.json', import.meta.url);
    const bytes = await readFile(url);
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Replay digest mismatch');
    const data = JSON.parse(bytes);
    if (data.Version !== 1 || data.ScenarioID !== candidate.ScenarioID ||
        data.Result.MissionID !== data.MissionID || data.Result.ProjectID !== data.ProjectID ||
        data.Result.OriginalPromptSHA256 !== createHash('sha256').update(scenarioByID(data.ScenarioID).MissionPrompt).digest('hex')) throw new Error('Replay identity mismatch');
    if ((!options.missionID || options.missionID === data.MissionID) && (!options.project || options.project === data.ProjectID)) return data;
  }
  throw new Error('No verified recording for this mission and project');
}
export async function playRecording(data, options, signal, update) {
  const tasks = new Map(), supervisors = new Map(), state = { MissionID: data.MissionID, ProjectID: data.ProjectID, StartedAt: data.Timeline[0]?.At, Tasks: [], Status: 'PLANNED' };
  let previous = data.Timeline[0]?.At, cursor = 0;
  for (const row of data.Timeline) {
    signal.throwIfAborted();
    if (options.view !== 'none') await sleep(Math.max(0, Math.min(450, Date.parse(row.At) - Date.parse(previous))), undefined, { signal });
    previous = row.At;
    let events = [];
    if (row.Type === 'OUTPUT') {
      const event = row.Event;
      if (event.Sequence !== cursor + 1 || event.MissionID !== data.MissionID) throw new Error('Replay journal gap or identity mismatch');
      cursor = event.Sequence;
      const task = tasks.get(event.TaskID);
      if (task && event.EventType === 'WORKER_STARTED') {
        task.WorkerID = event.WorkerID;
        task.ExecutionID = event.ExecutionID;
        const original = data.Result.Tasks.find(t => t.TaskID === event.TaskID && t.ExecutionID === event.ExecutionID)?.Identity;
        if (original) task.Identity = { Provider: original.Provider, ProfileID: original.ProfileID, RequestedModel: original.RequestedModel,
          RequestedReasoning: original.RequestedReasoning, Runtime: original.Runtime };
      }
      if (cursor > options.after) events = [event];
    } else if (row.Type === 'SUPERVISOR_UPDATE') {
      supervisors.set(row.Supervisor.ExecutionID, row.Supervisor);
      state.Supervisor = [...supervisors.values()];
    } else if (row.Type === 'MISSION_STATUS') state.Status = row.Status;
    else if (row.Type === 'TASK_TRANSITION') {
      const task = data.Result.Tasks.find(t => t.TaskID === row.TaskID);
      tasks.set(row.TaskID, { TaskID: row.TaskID, Title: task?.Title, Dependencies: task?.Dependencies, Kind: task?.Kind,
        Identity: tasks.get(row.TaskID)?.Identity, WorkerID: tasks.get(row.TaskID)?.WorkerID, ExecutionID: tasks.get(row.TaskID)?.ExecutionID, Status: row.Status });
      state.Tasks = [...tasks.values()];
    }
    if (tasks.size && data.Result.PlanRecovery) {
      state.PlanRecovery=data.Result.PlanRecovery;
      state.PlanSupervisor=boundPlanSupervisor(state.PlanRecovery,data.Result.PlanSupervisor ?? state.PlanRecovery.SupervisorInvocation);
    }
    if (row.Type==='COUNCIL_UPDATE' && row.Council?.SourceMissionID===data.MissionID) {
      state.Council=[...(state.Council ?? []).filter(a=>a.CouncilID!==row.Council.CouncilID || a.ParticipantID!==row.Council.ParticipantID),row.Council];
    }
    await update({ state: { ...state }, events, cursor, at: row.At, planning: tasks.size > 0,
      previousIdentityEvent: row.Type === 'OUTPUT' && cursor <= options.after ? row.Event : undefined });
  }
  if (state.Status !== data.Result.Status || cursor < options.after) throw new Error('Replay terminal state or cursor mismatch');
  const terminal=data.Result.PlanRecovery ? {...data.Result,PlanSupervisor:boundPlanSupervisor(data.Result.PlanRecovery,
    data.Result.PlanSupervisor ?? data.Result.PlanRecovery.SupervisorInvocation)} : data.Result;
  await update({ state: terminal, events: [], cursor, planning: true });
  return terminal;
}
