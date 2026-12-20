// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { appendSynced } from './mission-durable-io.js';
import { reconcileOperations } from './agent-commitment-ledger.js';

const exec = promisify(execFile);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const git = async (cwd, args, env) => exec('git', ['--no-optional-locks', ...args],
  { cwd, env, windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 })
  .then((result) => result.stdout, () => null);

export const readExecutionJournal = async (file, { strict = false } = {}) => {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const events = [];
  if (strict && raw && !raw.endsWith('\n')) return [{ Corrupt: true }];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      return strict ? [...events, { Corrupt: true }] : events;
    }
  }
  return events;
};

export const trustedTestResults = (events, { MissionID, TaskID, ExecutionID, Attempt, Nonce = null, Commands = null } = {}) => {
  const scoped = events.filter((event) => event?.EventType === 'TEST_COMPLETED' &&
    event.MissionID === MissionID && event.TaskID === TaskID && event.ExecutionID === ExecutionID);
  const relevant = Nonce === null ? scoped : scoped.filter((event) => event.Payload?.Nonce === Nonce);
  const Results = {};
  const dependencyLoads = new Map();
  const Conflicts = events.some((event) => event?.Corrupt) ? ['CORRUPT_EXECUTION_JOURNAL'] : [];
  let Untrusted = scoped.length - relevant.length;
  const required = Commands && new Map(Commands.map(entry => [entry.name, entry]));
  for (const event of relevant) {
    const evidenceID = event.Payload?.EvidenceID;
    const name = evidenceID ?? event.Payload?.command;
    const code = event.Payload?.exitCode;
    if (typeof name !== 'string' || !Number.isInteger(code)) {
      Conflicts.push('INVALID_TEST_EVENT');
      continue;
    }
    const expected = required?.get(name);
    const recorded = event.Payload?.Command;
    if ((required && !expected) || (evidenceID === undefined && expected?.requiresBinding) ||
        (evidenceID !== undefined && (event.Provenance !== 'executor' || evidenceID !== event.Payload.command ||
          typeof recorded?.Executable !== 'string' || !Array.isArray(recorded.Arguments) ||
          recorded.Arguments.some(arg => typeof arg !== 'string') ||
          (expected && (recorded.Executable !== expected.command ||
            JSON.stringify(recorded.Arguments) !== JSON.stringify(expected.args)))))) {
      Conflicts.push('TEST_COMMAND_BINDING_MISMATCH');
      continue;
    }
    if (Object.hasOwn(Results, name) && Results[name] !== code) Conflicts.push(`CONFLICTING_RESULT:${name}`);
    const report = event.Payload?.DependencyLoad;
    if (Object.hasOwn(Results, name) && JSON.stringify(dependencyLoads.get(name)) !== JSON.stringify(report)) {
      Conflicts.push('CONFLICTING_DEPENDENCY_REPORT');
    }
    if (report !== undefined) {
      const prefix = ExecutionID + '-test-';
      if (event.Provenance !== 'executor' || report?.MissionID !== MissionID || report.TaskID !== TaskID ||
          report.ExecutionID !== ExecutionID || report.Attempt !== Attempt || report.Test !== name ||
          typeof report.AttemptID !== 'string' || !report.AttemptID.startsWith(prefix) ||
          !(report.Status === 'UNKNOWN' && report.SHA256 === null ||
            report.Status === 'OBSERVED' && report.Scope === 'MAIN_PROCESS' && /^[a-f0-9]{64}$/u.test(report.SHA256))) {
        Conflicts.push('DEPENDENCY_REPORT_BINDING_MISMATCH');
      } else {
        dependencyLoads.set(name, report);
      }
    }
    Results[name] = code;
  }
  return { Results, Conflicts, Untrusted, Events: relevant.length, ...(dependencyLoads.size ? { DependencyLoads: dependencyLoads } : {}) };
};

export const worktreeState = async (path, { maxFiles = 500, maxBytes = 8 * 1024 * 1024, env } = {}) => {
  if (typeof path !== 'string' || path.length === 0) return null;
  const [head, status] = await Promise.all([git(path, ['rev-parse', 'HEAD'], env), git(path, ['status', '--porcelain=v1'], env)]);
  if (head === null || status === null) return null;
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', '--no-color'];
  const [diff, staged, listed] = await Promise.all([git(path, [...diffArgs, 'HEAD'], env),
    git(path, [...diffArgs, '--cached', 'HEAD'], env), git(path, ['ls-files', '-z', '--others', '--exclude-standard'], env)]);
  if (diff === null || staged === null || listed === null) return null;
  const all = listed.split('\0').filter(Boolean);
  const untracked = all.slice(0, maxFiles);
  let complete = all.length <= maxFiles;
  const contents = [];
  let bytes = 0;
  for (const file of untracked) {
    const buffer = await readFile(join(path, file)).catch(() => null);
    if (buffer === null) {
      contents.push(`${file}:UNREADABLE`);
      complete = false;
      continue;
    }
    bytes += buffer.length;
    if (bytes > maxBytes) {
      contents.push(`${file}:SIZE:${buffer.length}`);
      complete = false;
    } else {
      contents.push(`${file}:${sha256(buffer)}`);
    }
  }
  const trimmed = status.replace(/\r?\n/gu, '\n').trim();
  return { HEAD: head.trim(), Dirty: trimmed.length > 0, Complete: complete,
    ExcludedFiles: Math.max(0, all.length - maxFiles),
    Fingerprint: sha256(`${head.trim()}\n${trimmed}\n${sha256(diff)}\n${sha256(staged)}\n${contents.join('\n')}`) };
};

export const latestSnapshot = (events, { MissionID, TaskID, ExecutionID, Nonce = null } = {}) => {
  const snapshots = events.filter((event) => event?.EventType === 'WORKTREE_SNAPSHOT' &&
    event.MissionID === MissionID && event.TaskID === TaskID && event.ExecutionID === ExecutionID &&
    (Nonce === null || event.Payload?.Nonce === Nonce) && typeof event.Payload?.Fingerprint === 'string');
  return snapshots.at(-1)?.Payload ?? null;
};

export const insideWorktree = async (worktree, target) => {
  const base = await realpath(resolve(worktree)).catch(() => null);
  const path = await realpath(resolve(target)).catch(() => null);
  if (base === null || path === null) return false;
  const delta = relative(base, path);
  return delta === '' || (!delta.startsWith('..') && !isAbsolute(delta));
};

const DENIAL_FIELDS = ['MissionID', 'TaskID', 'Attempt', 'ExecutionID', 'Capability', 'Reason', 'Code'];
export const appendDenial = async (directory, denial = {}) => {
  const record = { At: new Date().toISOString(), Type: 'DENIED' };
  for (const field of DENIAL_FIELDS) {
    if (typeof denial[field] === 'string' || Number.isInteger(denial[field])) record[field] = denial[field];
  }
  if (typeof record.Reason !== 'string' || record.Reason.length === 0) record.Reason = 'DENIED';
  await mkdir(directory, { recursive: true });
  await appendSynced(join(directory, 'security-denials.jsonl'), `${JSON.stringify(record)}\n`);
  return record;
};

const OPERATION_FIELDS = ['OperationID', 'MissionID', 'TaskID', 'Attempt', 'ExecutionID', 'OperationType',
  'BudgetReservationID', 'ProviderRequestID', 'IdempotencyKey', 'State', 'Reason', 'StartedAt', 'FinishedAt',
  'Repository', 'WorktreePath', 'GitRef', 'BeforeSHA', 'SourceSHA', 'ExpectedSHA', 'ObservedSHA',
  'IndexBefore', 'IndexAfter', 'ReconciledAt', 'ExitCode'];
const operationWrites = new Map();
const serializeOperationAccess = (directory, run) => {
  const pending = (operationWrites.get(directory) ?? Promise.resolve()).then(run);
  const guarded = pending.catch(() => {});
  operationWrites.set(directory, guarded);
  guarded.then(() => { if (operationWrites.get(directory) === guarded) operationWrites.delete(directory); });
  return pending;
};
export const recordOperation = (directory, operation = {}) => serializeOperationAccess(directory, async () => {
  const record = { At: new Date().toISOString() };
  for (const field of OPERATION_FIELDS) {
    if (typeof operation[field] === 'string' || Number.isInteger(operation[field])) record[field] = operation[field];
  }
  await mkdir(directory, { recursive: true });
  await appendSynced(join(directory, 'operations.jsonl'), `${JSON.stringify(record)}\n`);
  return record;
});

const identityFields = ['MissionID', 'TaskID', 'Attempt', 'ExecutionID', 'OperationType', 'BudgetReservationID',
  'ProviderRequestID', 'IdempotencyKey', 'Repository', 'WorktreePath', 'GitRef', 'BeforeSHA', 'SourceSHA',
  'ExpectedSHA', 'IndexBefore', 'StartedAt'];
export const foldOperationEvents = (events = []) => {
  const operations = Object.create(null);
  const findings = [];
  for (const event of events) {
    if (event?.Corrupt || typeof event?.OperationID !== 'string' || !event.OperationID ||
      !['STARTED', 'SUCCEEDED', 'FAILED', 'UNCERTAIN'].includes(event.State)) {
      findings.push({ Code: 'INVALID_OPERATION' });
      continue;
    }
    const previous = operations[event.OperationID];
    const identityChanged = previous && identityFields.some((field) =>
      previous[field] !== undefined && event[field] !== undefined && previous[field] !== event[field]);
    const exactDestination = ['GIT_WORKTREE_ADD', 'GIT_BASE_ADVANCE', 'GIT_WORKER_CHECKPOINT'].includes(previous?.OperationType) &&
      previous.ExpectedSHA && previous.ExpectedSHA === event.ObservedSHA;
    const exactTransition = ['GIT_COMMIT', 'GIT_MERGE'].includes(previous?.OperationType) && previous.GitRef &&
      previous.BeforeSHA && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(event.ObservedSHA) &&
      event.Reason === 'EXACT_REFLOG_TRANSITION';
    const reconciled = previous?.State === 'UNCERTAIN' && event.State === 'SUCCEEDED' &&
      event.ReconciledAt && (exactDestination || exactTransition);
    const terminalConflict = previous && ['SUCCEEDED', 'FAILED', 'UNCERTAIN'].includes(previous.State) &&
      previous.State !== event.State && !reconciled;
    if (identityChanged || terminalConflict) {
      findings.push({ Code: 'OPERATION_CONFLICT', OperationID: event.OperationID });
      continue;
    }
    operations[event.OperationID] = { ...previous, ...event };
  }
  return { Operations: operations, Findings: findings, ...reconcileOperations(operations) };
};

export const readOperationJournal = (directory) => serializeOperationAccess(directory, async () => {
  const events = await readExecutionJournal(join(directory, 'operations.jsonl'), { strict: true });
  return foldOperationEvents(events);
});

