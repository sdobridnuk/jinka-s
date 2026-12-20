// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { plainText, separatorPart, statePart, textPart } from './mission-tui-theme.js';

export const QUALITY_TACTICS_VERSION = 1;
export const QUALITY_TACTICS = Object.freeze([
  Object.freeze({ Goal: 'reliability', Keywords: Object.freeze(['recover', 'retry', 'resume', 'restart', 'idempot', 'failure']),
    Checks: Object.freeze(['Failure/recovery fixture', 'Restart preserves evidence and WIP']) }),
  Object.freeze({ Goal: 'security', Keywords: Object.freeze(['auth', 'permission', 'credential', 'secret', 'injection', 'token']),
    Checks: Object.freeze(['Deny-by-default authority test', 'Secret-canary scan']) }),
  Object.freeze({ Goal: 'privacy', Keywords: Object.freeze(['privacy', 'personal', 'retention', 'gdpr', 'redact']),
    Checks: Object.freeze(['Outbound data-flow review', 'Redaction/canary test']) }),
  Object.freeze({ Goal: 'usability', Keywords: Object.freeze(['keyboard', 'accessibility', 'screen reader', 'tui', 'ux']),
    Checks: Object.freeze(['Keyboard-only path', 'ASCII/no-color fallback']) }),
  Object.freeze({ Goal: 'performance', Keywords: Object.freeze(['latency', 'performance', 'slow', 'memory', 'cpu', 'render']),
    Checks: Object.freeze(['Measured baseline', 'Bounded workload/regression threshold']) }),
  Object.freeze({ Goal: 'maintainability', Keywords: Object.freeze(['refactor', 'duplicate', 'complex', 'debt']),
    Checks: Object.freeze(['Focused regression tests', 'Diff/check and static analysis']) })
]);

const textOf = (value) => String(value ?? '').toLowerCase();
export const recommendQualityTactics = ({ wish = '', paths = [] } = {}) => {
  const haystack = `${textOf(wish)} ${paths.map(textOf).join(' ')}`;
  const recommendations = QUALITY_TACTICS.flatMap((entry) => {
    const matched = entry.Keywords.filter((keyword) => haystack.includes(keyword));
    return matched.length ? [{ Goal: entry.Goal, Matched: matched, Checks: entry.Checks }] : [];
  });
  return Object.freeze({ Version: QUALITY_TACTICS_VERSION, Recommendations: recommendations,
    Status: recommendations.length ? 'ADVISORY_ONLY' : 'NO_MATCH', Compliance: 'NOT_ASSESSED' });
};

export const qualityTacticLines = (recommendation, { formatParts = plainText } = {}) => {
  if (!recommendation?.Recommendations?.length) return [];
  return recommendation.Recommendations.map((entry) => formatParts([
    statePart(entry.Goal, 'warning'), separatorPart(' · '),
    textPart(entry.Checks.join(' + ')), separatorPart(' · '),
    statePart('advisory, not a compliance result', 'UNKNOWN')
  ]));
};
