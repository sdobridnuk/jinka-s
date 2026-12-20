// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const colors = { PLANNED: 90, CLAIMED: 90, BLOCKED: 90, RUNNING: 33, REVIEW: 33,
  INTEGRATION: 33, SUCCESS: 32, FAILED: 31, STUCK: 31, LOOP_DETECTED: 31 };
const paint = (text, status, enabled) => enabled ? `\x1b[${colors[status] ?? 0}m${text}\x1b[0m` : text;

export const missionTree = (state, { collapsed = new Set(), color = false } = {}) => {
  const children = new Map();
  for (const task of state.Tasks) {
    const parent = task.ParentTaskID ?? null;
    children.set(parent, [...(children.get(parent) ?? []), task]);
  }
  const lines = [`Mission ${state.MissionID} — ${state.Status}`];
  const visit = (parent, prefix = '') => {
    const items = children.get(parent) ?? [];
    items.forEach((task, index) => {
      const last = index === items.length - 1;
      const branch = last ? '└─' : '├─';
      const hasChildren = (children.get(task.TaskID) ?? []).length > 0;
      const marker = hasChildren ? (collapsed.has(task.TaskID) ? '[+]' : '[-]') : '   ';
      const detail = [task.WorkerID && `worker=${task.WorkerID}`,
        task.AssignedProfileID && `profile=${task.AssignedProfileID}`,
        task.Dependencies.length && `depends=${task.Dependencies.join(',')}`,
        task.CurrentStep && `step=${task.CurrentStep}`,
        task.FailureReason && `error=${task.FailureReason}`,
        task.LogPath && `log=${task.LogPath}`].filter(Boolean).join(' ');
      lines.push(`${prefix}${branch} ${marker} ${paint(task.Status, task.Status, color)} ${task.TaskID}: ${task.Title}${detail ? ` (${detail})` : ''}`);
      if (hasChildren && !collapsed.has(task.TaskID)) visit(task.TaskID, `${prefix}${last ? '   ' : '│  '}`);
    });
  };
  visit(null);
  return lines.join('\n');
};
