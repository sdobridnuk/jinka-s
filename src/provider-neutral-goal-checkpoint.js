// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';

const sha = /^[a-f0-9]{64}$/;
const git = /^[a-f0-9]{40}$/;
const id = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const tainted = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{20,}/;
const fields = ['GoalID', 'MissionID', 'TaskID', 'ExecutionID', 'ContextSummary', 'GitHead', 'WorktreeStateSHA256',
  'ArtifactSHA256', 'EvidenceSHA256', 'BudgetReservationID', 'Decision', 'NextAction'];
const matches = (value, grammar) => typeof value === 'string' && grammar.test(value);
const bounded = (value, max) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= max && !tainted.test(value) && !value.includes('\0');

export function providerNeutralCheckpoint(input) {
  if (!input || Object.keys(input).some(key => !fields.includes(key)) ||
      ![input.GoalID, input.MissionID, input.TaskID, input.ExecutionID, input.BudgetReservationID].every(value => matches(value, id)) ||
      !bounded(input.ContextSummary, 2048) || !bounded(input.Decision, 512) || !bounded(input.NextAction, 512) ||
      !matches(input.GitHead, git) || !matches(input.WorktreeStateSHA256, sha) ||
      ![input.ArtifactSHA256, input.EvidenceSHA256].every(values => Array.isArray(values) && values.length <= 32 &&
        values.every(value => matches(value, sha)))) throw new Error('PROVIDER_NEUTRAL_CHECKPOINT_INVALID');
  const State = Object.fromEntries(fields.map(key => [key, Array.isArray(input[key]) ? Object.freeze([...input[key]]) : input[key]]));
  return Object.freeze({ SHA256: createHash('sha256').update(JSON.stringify(State)).digest('hex'), State: Object.freeze(State) });
}

export function verifyNeutralResume(checkpoint, { goalID, gitHead, worktreeStateSHA256, allowed }) {
  const actual = providerNeutralCheckpoint(checkpoint?.State);
  if (!checkpoint || actual.SHA256 !== checkpoint.SHA256 || actual.State.GoalID !== goalID ||
      actual.State.GitHead !== gitHead || actual.State.WorktreeStateSHA256 !== worktreeStateSHA256 || !allowed) {
    throw new Error('PROVIDER_NEUTRAL_RESUME_DENIED');
  }
  return actual.State;
}
