// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const ACTIVE_STATUSES = new Set(['RUNNING', 'PAUSING', 'RESUMING', 'CLAIMED', 'REVIEW', 'INTEGRATION']);
export const TERMINAL_STATUSES = new Set(['SUCCESS', 'FAILED', 'STUCK', 'PAUSED', 'RECOVERY_REQUIRED',
  'CANCELLED', 'INTERRUPTED', 'LOOP_DETECTED', 'BLOCKED', 'PARTIAL']);

const valid = (stamp) => typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)) ? stamp : null;
const latest = (stamps) => stamps.map(valid).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
const earliest = (stamps) => stamps.map(valid).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

export const durationWindow = (state, now = new Date().toISOString()) => {
  if (!state) return null;
  const tasks = state.Tasks ?? [];
  const start = valid(state.StartedAt) ?? earliest(tasks.map((task) => task.StartedAt)) ?? valid(state.CreatedAt);
  if (!start) return null;
  if (ACTIVE_STATUSES.has(state.Status)) return { start, end: now, live: true };
  const terminalTaskEnd = latest(tasks.filter((task) => TERMINAL_STATUSES.has(task.Status)).map((task) => task.FinishedAt));
  const updated = valid(state.UpdatedAt) && Date.parse(state.UpdatedAt) >= Date.parse(start) ? state.UpdatedAt : null;
  const end = valid(state.FinishedAt) ?? (TERMINAL_STATUSES.has(state.Status) ? terminalTaskEnd ?? updated : null);
  return end ? { start, end, live: false } : null;
};

export const durationMs = (state, now) => {
  const window = durationWindow(state, now);
  return window ? Math.max(0, Date.parse(window.end) - Date.parse(window.start)) : null;
};

export const formatDuration = (state, now) => {
  const ms = durationMs(state, now);
  if (ms === null) return 'UNKNOWN';
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
};
