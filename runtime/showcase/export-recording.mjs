// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activityTimestamp, eventSourceTimestamp } from '../../src/activity-timestamp.js';
import { scenarioByID, catalogRoot } from '../../src/showcase-catalog.js';
import { missionResult } from '../../src/mission-observer.js';
import { supervisorExecutions } from '../../src/mission-supervisor-executions.js';
import { recordedIdentity, modelObservation } from '../../src/screenplay-identity.js';
const [id, directory] = process.argv.slice(2), story = scenarioByID(id);
const hash = data => createHash('sha256').update(data).digest('hex');
const read = file => readFile(join(directory, file));
const [snapshot, journal, output] = await Promise.all(['mission.json','events.jsonl','output.jsonl'].map(read));
const state = JSON.parse(snapshot);
const supervisorJournal = await read('supervisor-executions.jsonl').catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
const result = missionResult({ ...state, SupervisorExecutions: await supervisorExecutions(directory).replay() });
const wantFailure = story.Alias === 'S04';
if (basename(directory) !== state.MissionID || !state.ProjectID.startsWith('lab-' + story.Alias.toLowerCase() + '-') ||
    result.OriginalPromptSHA256 !== hash(story.MissionPrompt) || state.Status !== (wantFailure ? 'FAILED' : 'SUCCESS')) throw new Error('Unverified scenario result');
const rows = bytes => bytes.toString().trim().split(/\r?\n/).map(s => JSON.parse(s));
const events = rows(output), transitions = rows(journal);
if ([...events, ...transitions].some(r => r.MissionID !== state.MissionID) ||
    events.some((r,i) => r.Sequence !== i+1)) throw new Error('Journal scope or sequence mismatch');
const workers = result.Tasks.filter(t => t.Kind !== 'integration');
if (workers.length !== story.WorkerRequirements || workers.some(t => !events.some(e => e.ExecutionID === t.ExecutionID && e.EventType === 'WORKER_STARTED'))) throw new Error('Missing Worker evidence');
for (const t of workers) {
  if (wantFailure && t.TaskID === 'fault') {
    if (!t.FailureReason?.startsWith('EXIT_23')) throw new Error('Worker failure not reproduced');
  } else if (!t.EvidenceSHA256 || t.Status !== 'SUCCESS' || !events.some(e => e.ExecutionID === t.ExecutionID &&
      e.EventType === 'TEST_COMPLETED' && e.Payload.exitCode === 0)) throw new Error('Unverified Worker test');
}
if (result.Tasks.find(t => t.Kind === 'integration')?.Status !== (wantFailure ? 'BLOCKED' : 'SUCCESS')) throw new Error('Integration evidence missing');
const timeline = transitions.filter(r => ['MISSION_STATUS','TASK_TRANSITION','MISSION_CREATED'].includes(r.Type))
  .map(({ At, Type, Status, TaskID }) => ({ At, Type, Status, TaskID }));
for (const attempt of supervisorJournal ? rows(supervisorJournal) : []) {
  if (attempt.MissionID !== state.MissionID) throw new Error('Supervisor mission mismatch');
  timeline.push({ At: attempt.FinishedAt ?? attempt.StartedAt, Type: 'SUPERVISOR_UPDATE',
    Supervisor: { Phase: attempt.Phase, Status: attempt.Status, ExecutionID: attempt.ExecutionID, Identity: recordedIdentity(attempt) } });
}
for (const event of events) {
  const sourceTime = eventSourceTimestamp(event);
  const { Timestamp, MissionID, TaskID, ExecutionID, WorkerID, Sequence, EventType, Payload } = event;
  const observed = modelObservation(event);
  const meta = observed ? { AgentID: event.AgentID === 'SUPERVISOR' ? 'SUPERVISOR' : undefined,
    Provenance: event.Provenance, Provider: observed.provider, RuntimeModel: observed.model, RequestedModel: observed.requested,
    ProfileID: observed.profileID, EffectiveReasoningEffort: observed.reasoning,
    ...(observed.cost ? { ActualBilledCost: event.ActualBilledCost, Currency: event.Currency } : {}),
    Payload: { type: EventType === 'TURN_COMPLETED' ? 'turn.completed' : 'provider.model',
      ...(observed.reasoning ? { reasoning_source: 'provider', effective_reasoning_effort: observed.reasoning } : {}),
      ...(observed.tokens ? { usage: { input_tokens: observed.tokens.input, output_tokens: observed.tokens.output } } : {}) } } : {};
  timeline.push({ At: Timestamp, Type: 'OUTPUT', Event: { Timestamp, ...(typeof sourceTime === 'string' ? { SourceTimestamp: activityTimestamp(sourceTime, 'UTC').startsWith('?') ? 'UNKNOWN' : sourceTime } : {}), MissionID, TaskID, ExecutionID, WorkerID, Sequence,
    EventType, ...meta, ...(EventType === 'TEST_COMPLETED' ? { ExitCode: Payload.exitCode, Test: Payload.command } : {}) } });
}
timeline.sort((a,b) => a.At.localeCompare(b.At));
const provenance = { MissionID: state.MissionID, MissionSnapshotSHA256: hash(snapshot), EventJournalSHA256: hash(journal), OutputJournalSHA256: hash(output) };
if (supervisorJournal) provenance.SupervisorJournalSHA256 = hash(supervisorJournal);
const body = JSON.stringify({ Version: 1, ScenarioID: story.ScenarioID, MissionID: state.MissionID, ProjectID: state.ProjectID,
  Provenance: provenance, Result: result, Timeline: timeline }, null, 2) + '\n';
const dest = fileURLToPath(new URL(story.FallbackRecording + '/', import.meta.url));
await mkdir(dest, { recursive: true });
await writeFile(join(dest, 'timeline.json'), body, { flag: 'wx' });
await writeFile(join(catalogRoot, story.ScenarioID, 'FIXTURE_MANIFEST.json'), JSON.stringify({ ...story, RecordingSHA256: hash(body) }, null, 2) + '\n');
console.log(story.Alias, state.MissionID, state.Status, hash(body));
