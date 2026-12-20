// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { stripVTControlCharacters } from 'node:util';
import { eventActivityTime } from './activity-timestamp.js';
import { semantic } from './screenplay-theme.js';

export const sanitizedLine = value => stripVTControlCharacters(String(value ?? ''))
  .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  .replace(/(?:bearer\s+|basic\s+)[\w.+/=-]+/giu, '[redacted]')
  .replace(/(\b(?:pin|пин(?:-код)?)\s+)\d{3,12}\b/giu, '$1[redacted]')
  .replace(/(?:sk-|github_pat_|gh[pousr]_|xox[bap]-)[\w-]+/giu, '[redacted]')
  .replace(/((?:authorization|api[-_]?key|token|password|pin|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1[redacted]')
  .replace(/((?:--?)(?:api[-_]?key|password|pin|token|secret)\s+)(?:"[^"]*"|'[^']*'|\S+)/giu, '$1[redacted]')
  .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[redacted]@');

export const activityText = value => sanitizedLine(value).replace(/\s+/gu, ' ').trim();

export function eventDetailValue(key,value) {
  const sensitive = /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|authorization|password|secret|pin|token)$/iu;
  if (sensitive.test(key)) return '[redacted]';
  const text = typeof value === 'object' ? JSON.stringify(value,(name,item) => sensitive.test(name) ? '[redacted]' : item) : value;
  return activityText(text);
}

function commandSummary(command) {
  const clean = activityText(command);
  const unwrapped = clean.match(/^(?:"[^"]*(?:powershell|pwsh)(?:\.exe)?"|(?:powershell|pwsh)(?:\.exe)?)\s+(?:-NoProfile\s+)?-Command\s+["']?([^|;&]+)/iu)?.[1] ?? clean;
  const words = unwrapped.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? [];
  const exe = words.shift()?.replace(/^["']|["']$/gu, '').split(/[\\/]/u).at(-1);
  if (!/^[\w.-]{1,80}$/u.test(exe ?? '')) return 'command (arguments in Details)';
  const args = [];
  for (const raw of words.slice(0, 5)) {
    const word = raw.replace(/^["']|["']$/gu,'').replace(/^[A-Z]:[\\/]/iu, '');
    if (/pin|token|auth|password|secret|api.?key|credential/iu.test(word) || !/^(?:--?[\w-]+|test|run|status|diff|show|log|build|check|[\w./\\-]+\.(?:m?js|cjs|ts|md|json|py))$/iu.test(word)) break;
    args.push(word);
  }
  return [exe, ...args].join(' ');
}

export function missionActivity(event, tasks = [], zone) {
  const p = event.Payload ?? {}, item = p.item ?? {};
  const task = tasks.find(t => t.TaskID === event.TaskID);
  const attempt = task?.Attempts?.find(a => a.ExecutionID === event.ExecutionID);
  const same = !event.ExecutionID || task?.ExecutionID === event.ExecutionID;
  const workerID = event.WorkerID ?? attempt?.WorkerID ?? (same ? task?.WorkerID : null);
  const workerNumber = workerID == null ? null : /^(?:worker-)?(\d+)$/iu.exec(String(workerID))?.[1] ?? null;
  const role = activityText(event.AssignedRole ?? attempt?.AssignedRole ?? (same ? task?.AssignedRole ?? task?.Kind : null) ??
    event.Role ?? (workerID == null ? event.AgentID : null)).toUpperCase() || 'UNKNOWN';
  const actor = event.Provenance === 'owner' ? 'OWNER' : workerID == null ? activityText(event.AgentID ?? event.Provider) || 'Unknown actor' :
    workerNumber == null ? activityText(workerID) : 'WORKER-' + workerNumber;
  const identity = workerNumber == null ? actor : 'W#' + workerNumber;
  const type = event.EventType ?? 'EVENT';
  const command = item.command ?? p.command;
  const code = event.ExitCode ?? p.exitCode ?? item.exit_code;
  const result = Number.isInteger(code) ? 'exit ' + code : activityText(p.status ?? item.status);
  const reasons = [p.Reason, p.reason, p.error?.message, p.message, typeof p.error === 'string' && p.error,
    ...(Array.isArray(p.Errors) ? p.Errors.map(e => typeof e === 'string' ? e : [e.instancePath ?? e.field,e.message].filter(Boolean).join(' ')) : [])].filter(Boolean);
  const message = typeof p === 'string' ? p : item.text ?? p.Text ?? p.text;
  const action = type.replaceAll('_',' ').toLowerCase();
  const changes = Array.isArray(item.changes) ? item.changes.map(c => [c.kind,c.path?.split(/[\\/]/u).at(-1)].filter(Boolean).join(' ')).join(', ') : '';
  const tool = [item.name ?? item.tool ?? p.tool ?? item.type, item.query ?? item.path ?? p.path].filter(Boolean).join(' ');
  const facts = [];
  if (type === 'STRUCTURED_OUTPUT_VALIDATED' && p.Valid === true) facts.push(p.Repaired ? 'Repaired format verified' : 'Result format verified');
  if (type === 'WORKTREE_SNAPSHOT') {
    if (typeof p.Dirty === 'boolean') facts.push(p.Dirty ? 'Uncommitted changes' : 'Clean worktree');
    if (p.HEAD) facts.push('HEAD ' + p.HEAD);
  }
  if (type === 'WORKER_STARTUP_COMPLETED' && p.ProcessConfirmed === true) facts.push('Process confirmed');
  if (type === 'WORKER_HEARTBEAT') facts.push(p.step ?? p.CurrentStep ?? 'No additional context');
  if (typeof p.ElapsedMs === 'number') facts.push(p.ElapsedMs + ' ms');
  const summary = typeof message === 'string' && /^\s*[[{]/u.test(message) ? 'Structured response (see Details)' : message;
  const target = activityText(reasons.join(' · ') || (command && commandSummary(command)) || changes || summary || event.Test || facts.join(' · ') || tool ||
    p.type || p.code || 'Details unavailable');
  const severity = Number.isInteger(code) && code !== 0 ? 'fail' : semantic(type);
  const taskID = activityText(event.TaskID);
  const source = workerID == null ? identity : identity + ' · ' + role;
  return { timestamp:eventActivityTime(event,zone), workerID, workerNumber, role, taskID, actor, source,
    action, target, result, severity, provenance:activityText(event.Provenance), sequence:event.Sequence,
    text:[action,target,result].filter(Boolean).join(' · ') };
}

export function activityMatches(event, detail, query) {
  const fields = {worker:[detail.workerID,detail.workerNumber,detail.actor,detail.source].join(' '), role:detail.role,
    type:event.EventType, severity:detail.severity, time:detail.timestamp, task:detail.taskID};
  const text = [...Object.values(fields),detail.text].join(' ').toLowerCase();
  return activityText(query).toLowerCase().split(/\s+/u).every(term => {
    const split = term.indexOf(':');
    const key = term.slice(0,split);
    return split > 0 && Object.hasOwn(fields,key) ? String(fields[key]).toLowerCase().includes(term.slice(split+1)) : text.includes(term);
  });
}
export function groupedActivity(events) {
  const rows = [];
  for (const event of events) {
    const last = rows.at(-1);
    if (event.EventType === 'WORKER_HEARTBEAT' && last?.event.EventType === event.EventType &&
        last.event.ExecutionID === event.ExecutionID && last.event.TaskID === event.TaskID && last.event.WorkerID === event.WorkerID &&
        JSON.stringify(last.event.Payload) === JSON.stringify(event.Payload)) {
      last.count++;
    } else rows.push({event,count:1});
  }
  return rows;
}
