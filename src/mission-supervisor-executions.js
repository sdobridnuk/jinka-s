// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appendSynced } from './mission-durable-io.js';

const corruptHistory = () => Object.assign(new Error('Invalid Supervisor execution journal'),
  { code: 'CORRUPT_SUPERVISOR_JOURNAL' });

export const supervisorExecutions = (directory) => {
  const path = join(directory, 'supervisor-executions.jsonl');
  let chain = Promise.resolve();
  const replay = async () => {
    let raw;
    try { raw = await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    if (raw && !raw.endsWith('\n')) throw corruptHistory();
    const byID = new Map();
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      let event;
      try { event = JSON.parse(line); } catch { throw corruptHistory(); }
      if (!event?.ExecutionID || event.Role !== 'SUPERVISOR') throw corruptHistory();
      const prior = byID.get(event.ExecutionID);
      if (prior && (prior.MissionID !== event.MissionID || prior.Phase !== event.Phase || prior.Attempt !== event.Attempt ||
          prior.Status !== 'RUNNING' && JSON.stringify(prior) !== JSON.stringify(event))) throw corruptHistory();
      byID.set(event.ExecutionID, event);
    }
    return [...byID.values()];
  };
  const append = (event) => {
    const operation = chain.then(async () => { await mkdir(directory, { recursive: true });
      await appendSynced(path, `${JSON.stringify(event)}\n`); return event; });
    chain = operation.catch(() => {});
    return operation;
  };
  const start = async ({ MissionID, PromptID = null, Phase, profile }) => {
    const attempts = await replay();
    const item = { AgentID: 'SUPERVISOR', ParentAgentID: null, Role: 'SUPERVISOR',
      ExecutionID: `supervisor-${randomUUID()}`, Attempt: attempts.length + 1,
      MissionID, PromptID, Phase, Provider: profile?.Provider ?? null,
      RequestedModel: profile?.ModelID ?? null, ReasoningEffort: profile?.ReasoningEffort ?? null,
      StartedAt: new Date().toISOString(), FinishedAt: null, DurationMs: null,
      Status: 'RUNNING', PlanArtifact: null, FailureReason: null };
    return append(item);
  };
  const finish = async (item, status, fields = {}) => {
    const FinishedAt = new Date().toISOString();
    return append({ ...item, ...fields, Status: status, FinishedAt,
      DurationMs: Math.max(0, Date.parse(FinishedAt) - Date.parse(item.StartedAt)) });
  };
  const recover = async () => {
    for (const item of await replay()) if (item.Status === 'RUNNING') await finish(item, 'INTERRUPTED',
      { FailureReason: 'CONTROLLER_RESTART', TerminationReason: 'CONTROLLER_LOST',
        CleanupVerified: false, RecoveryRequired: true });
    return replay();
  };
  return Object.freeze({ path: () => path, replay, start, finish, recover });
};
