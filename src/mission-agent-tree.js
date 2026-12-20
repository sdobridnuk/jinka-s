// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { fieldParts, plainText, separatorPart, statePart, textPart } from './mission-tui-theme.js';

const stamp = (value, locale = 'ru-RU') => value ? new Intl.DateTimeFormat(locale, {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hour12: false }).format(new Date(value)) : 'UNAVAILABLE';
const clock = (ms) => { const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`; };

export const agentExecutionDetails = (attempt, { now = Date.now(), locale = 'ru-RU', compact = false, formatParts = plainText } = {}) => {
  const elapsed = attempt.StartedAt ? attempt.Status === 'RUNNING' ? Math.max(0, now - Date.parse(attempt.StartedAt)) :
    attempt.DurationMs ?? (attempt.FinishedAt ? Date.parse(attempt.FinishedAt) - Date.parse(attempt.StartedAt) : null) : null;
  const duration = elapsed === null ? 'UNAVAILABLE' : clock(elapsed);
  const started = stamp(attempt.StartedAt, locale);
  const model = attempt.RequestedModel ? textPart(attempt.RequestedModel, 'identifier') : statePart('UNKNOWN');
  const agent = attempt.AgentID ? textPart(attempt.AgentID, 'identifier') : statePart('UNAVAILABLE');
  if (compact) return formatParts([agent, textPart(' '), statePart(attempt.Status),
    textPart(' '), statePart(attempt.Provider ?? 'UNKNOWN'), separatorPart('/'), model, textPart(` Started ${started} ${duration}`)]);
  const fields = (...items) => formatParts(items.flatMap(([label, value], index) =>
    [...(index ? [textPart('  ')] : []), ...fieldParts(label, value, ': ')]));
  return [
    fields(['Agent', agent], ['Role', statePart(attempt.Role ?? 'UNAVAILABLE')],
      ['Status', statePart(attempt.Status)]),
    fields(['Provider', statePart(attempt.Provider ?? 'UNKNOWN')], ['ModelID', model],
      ['ReasoningEffort', statePart(attempt.ReasoningEffort ?? 'UNKNOWN')]),
    fields(['Started At', statePart(started)], ['Finished At', statePart(stamp(attempt.FinishedAt, locale))]),
    fields([attempt.Status === 'RUNNING' ? 'In Work' : 'Worked', statePart(duration)], ['Attempt', statePart(attempt.Attempt ?? 'UNAVAILABLE')]),
    fields(['ExecutionID', statePart(attempt.ExecutionID ?? 'UNAVAILABLE')], ['TaskID', statePart(attempt.TaskID ?? 'UNAVAILABLE')]),
    fields(['ResultSummary', attempt.ResultSummary ?? attempt.Summary ?? statePart('UNAVAILABLE')]),
    fields(['FailureReason', attempt.FailureReason ?? 'none'])
  ];
};

export const executionAttempts = (mission) => [
  ...(mission?.SupervisorExecutions ?? []).map((attempt) => ({ ...attempt,
    ResultSummary: attempt.Review?.reason ?? (attempt.PlanArtifact ? 'Plan recorded' : null) })),
  ...(mission?.Tasks ?? []).flatMap((task) => (task.Attempts ?? []).map((attempt) => ({ ...attempt,
    ResultSummary: task.Summary ?? attempt.ResultSummary ?? null })))
];

export const agentTreeRows = (mission, options = {}) => executionAttempts(mission)
  .flatMap((attempt) => agentExecutionDetails(attempt, options));
