// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const defaultOwnership = fileURLToPath(new URL('../../runtime/process-ownership/', import.meta.url));
const active = new Set();
const sleepSync = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

export const OUTCOME_SUCCESS = 'SUCCESS';
export const OUTCOME_FAILED = 'FAILED';
export const OUTCOME_ABORTED = 'ABORTED';
export const OUTCOME_UNKNOWN = 'UNKNOWN';

export const readProcStat = (pid, read = (path) => readFileSync(path, 'utf8')) => {
  const content = read(`/proc/${pid}/stat`);
  const open = content.indexOf('(');
  const close = content.lastIndexOf(')');
  if (open < 0 || close < open) throw new Error('PROC_STAT_INVALID');
  const fields = content.slice(close + 2).trim().split(/\s+/);
  if (fields.length < 20) throw new Error('PROC_STAT_INVALID');
  return Object.freeze({ pid: Number(content.slice(0, open).trim()), state: fields[0],
    parent: Number(fields[1]), group: Number(fields[2]), startTime: fields[19] });
};

export const processStartTime = (pid, read) => readProcStat(pid, read).startTime;

export const classifyOutcome = (record) => {
  if (record.Outcome) return record.Outcome;
  if (record.State !== 'EXITED') return OUTCOME_UNKNOWN;
  if (record.ErrorCode) return record.ErrorCode === 'START_FAILED' ? OUTCOME_FAILED : OUTCOME_UNKNOWN;
  if (record.TerminationReason === 'PROCESS_EXITED') return record.ExitCode === 0 ? OUTCOME_SUCCESS : OUTCOME_FAILED;
  if (['ABORTED', 'TIMED_OUT', 'CONTROLLER_LOST'].includes(record.TerminationReason)) return OUTCOME_ABORTED;
  return OUTCOME_UNKNOWN;
};

const ownershipDirectory = (options = {}) => (
  options.ownershipDirectory ?? process.env.JINKA_PROCESS_OWNERSHIP_DIR ?? defaultOwnership
);

const save = (path, record) => {
  const fd = openSync(path, 'w');
  try {
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const append = (path, record) => {
  const fd = openSync(path, 'a');
  try {
    writeFileSync(fd, `${JSON.stringify(record)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const persist = (metadata, record) => {
  save(metadata, record);
  append(`${metadata}.jsonl`, record);
};

export const groupAlive = (pgid, kill = process.kill) => {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    return true;
  }
};

export const signalGroup = (pgid, signal, kill = process.kill) => {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) throw new Error('UNSAFE_PROCESS_GROUP');
  try {
    kill(-pgid, signal);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};

export const terminateGroup = (pgid, { graceMs = 300, kill = process.kill, sleep = sleepSync,
  verify = () => true } = {}) => {
  if (!groupAlive(pgid, kill)) return true;
  if (!verify()) return false;
  signalGroup(pgid, 'SIGTERM', kill);
  const graceful = Date.now() + graceMs;
  while (Date.now() < graceful) {
    if (!groupAlive(pgid, kill)) return true;
    sleep(20);
  }
  if (verify() && signalGroup(pgid, 'SIGKILL', kill)) {
    const hard = Date.now() + 2000;
    while (Date.now() < hard) {
      if (!groupAlive(pgid, kill)) return true;
      sleep(20);
    }
  }
  return !groupAlive(pgid, kill);
};

const owned = (record, identity) => {
  if (!Number.isInteger(record.ProcessID) || record.ProcessID <= 1) return false;
  try {
    const stat = identity(record.ProcessID);
    return stat.pid === record.ProcessID && stat.startTime === record.StartTime &&
      stat.group === record.ProcessGroupID && stat.group === stat.pid;
  } catch {
    return false;
  }
};

const failure = (record) => Object.assign(new Error(`JINKA_${record.Platform.toUpperCase()}_JOBHOST ${record.ErrorCode} at ${record.FailureStage}`),
  record, { code: record.ErrorCode, category: record.ErrorCode, processOutcome: record });

export const startPosixJob = (platform, identity, command, args, signal, dir, executionID, options = {}) => {
  const containment = options.processContainment ?? 'process-group';
  if (platform === 'macos' && containment === 'cgroup-v2') throw new Error('INVALID_PROCESS_CONTAINMENT');
  if (!['none', 'process-group', 'cgroup-v2'].includes(containment)) throw new Error('INVALID_PROCESS_CONTAINMENT');
  const jobID = randomUUID();
  const metadata = join(ownershipDirectory(options), `${executionID}.json`);
  let record = { ProtocolVersion: 1, Platform: platform, ExecutionID: executionID, JobID: jobID,
    State: 'CREATED', ProcessID: null, ProcessGroupID: null, StartTime: null, Containment: containment,
    FailureStage: 'HOST_LAUNCH', ErrorCode: null, TerminationReason: null, ExitCode: null,
    CleanupVerified: false, GroupCleanupVerified: false, RecoveryRequired: false,
    Outcome: OUTCOME_UNKNOWN, CreatedAt: new Date().toISOString() };
  if (!/^[\w-]{1,128}$/.test(executionID)) throw failure({ ...record, State: 'EXITED', ErrorCode: 'START_FAILED', FailureStage: 'IDENTITY' });
  if (containment === 'cgroup-v2') {
    throw failure({ ...record, State: 'EXITED', ErrorCode: 'CONTAINMENT_UNAVAILABLE', FailureStage: 'CONTAINMENT' });
  }
  try {
    mkdirSync(dirname(metadata), { recursive: true, mode: 0o700 });
    const claim = openSync(metadata, 'wx');
    closeSync(claim);
    save(metadata, record);
  } catch (error) {
    throw failure({ ...record, State: 'EXITED', ErrorCode: error.code === 'EEXIST' ? 'DUPLICATE_EXECUTION' : 'START_FAILED',
      FailureStage: 'METADATA_CREATE', TerminationReason: 'START_FAILED' });
  }
  let raw;
  try {
    raw = spawn(command, args, { cwd: dir, detached: containment !== 'none', stdio: 'pipe',
      shell: options.shell ?? false, windowsHide: true, env: options.env });
  } catch {
    record = { ...record, State: 'EXITED', ErrorCode: 'START_FAILED', FailureStage: 'HOST_LAUNCH',
      Outcome: OUTCOME_FAILED, TerminationReason: 'START_FAILED' };
    persist(metadata, record);
    throw failure(record);
  }
  const child = new EventEmitter();
  Object.assign(child, { stdin: raw.stdin, stdout: raw.stdout, stderr: raw.stderr, pid: raw.pid,
    spawnfile: command, spawnargs: [command, ...args], exitCode: null, signalCode: null,
    containment: containment === 'none' ? 'none' : 'process-group', executionID, jobID, metadataPath: metadata });
  child.platform = platform;
  active.add(child);
  child.completed = new Promise((resolve) => child.once('close', () => resolve(child.processOutcome)));
  let readyResolve;
  let readyReject;
  let ended = false;
  let cancelling = false;
  let reason = null;
  child.ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.ready.catch(() => {});
  child.stdin.on('error', () => {});
  const finalize = (outcome, termination, errorCode = null) => {
    if (ended) return child.processOutcome;
    ended = true;
    active.delete(child);
    record = { ...record, State: 'EXITED', TerminationReason: termination, ErrorCode: errorCode,
      Outcome: outcome, ExitCode: child.exitCode ?? record.ExitCode };
    try {
      persist(metadata, record);
    } catch {
      record = { ...record, ErrorCode: 'CLEANUP_FAILED', Outcome: OUTCOME_UNKNOWN, RecoveryRequired: true, CleanupVerified: false };
    }
    child.processOutcome = record;
    if (record.ErrorCode && record.ErrorCode !== 'ABORTED' && record.ErrorCode !== 'TIMED_OUT') {
      const error = failure(record);
      readyReject(error);
      if (child.listenerCount('error')) child.emit('error', error);
    } else {
      readyResolve(record);
    }
    return record;
  };
  let cleanup;
  const cancel = () => {
    if (ended || cancelling) return;
    cancelling = true;
    reason = signal?.reason?.name === 'TimeoutError' ? 'TIMED_OUT' : 'ABORTED';
    if (record.State === 'RUNNING') cleanup = cancelOwned();
  };
  const cancelOwned = async () => {
    const group = record.ProcessGroupID;
    try {
      if (!group) { raw.kill('SIGKILL'); return false; }
      if (!owned(record, identity)) return !groupAlive(group);
      signalGroup(group, 'SIGTERM');
      const deadline = Date.now() + (options.graceMs ?? 300);
      while (groupAlive(group) && Date.now() < deadline) await delay(20);
      if (groupAlive(group) && owned(record, identity)) signalGroup(group, 'SIGKILL');
      const hard = Date.now() + 2000;
      while (groupAlive(group) && Date.now() < hard) await delay(20);
      return !groupAlive(group);
    } catch {
      return false;
    }
  };
  const reapSurvivors = async (group) => {
    try {
      signalGroup(group, 'SIGTERM');
      const deadline = Date.now() + (options.graceMs ?? 300);
      while (groupAlive(group) && Date.now() < deadline) await delay(20);
      if (groupAlive(group)) signalGroup(group, 'SIGKILL');
      const hard = Date.now() + 2000;
      while (groupAlive(group) && Date.now() < hard) await delay(20);
      return !groupAlive(group);
    } catch {
      return false;
    }
  };
  child.kill = () => { cancel(); return true; };
  const aborted = () => cancel();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', aborted, { once: true });
  raw.once('spawn', () => {
    try {
      const stat = identity(raw.pid);
      if (stat.pid !== raw.pid || (containment !== 'none' && stat.group !== raw.pid)) {
        throw new Error('PROCESS_IDENTITY_MISMATCH');
      }
      record = { ...record, State: 'RUNNING', ProcessID: raw.pid,
        ProcessGroupID: containment === 'none' ? null : stat.group, StartTime: stat.startTime };
      persist(metadata, record);
      readyResolve(record);
      if (cancelling) cleanup = cancelOwned();
    } catch {
      record = { ...record, ErrorCode: 'START_FAILED', FailureStage: 'OWNERSHIP', Outcome: OUTCOME_UNKNOWN,
        RecoveryRequired: true, TerminationReason: 'START_FAILED' };
      raw.kill('SIGKILL');
    }
  });
  raw.on('error', (error) => {
    record = { ...record, ErrorCode: 'START_FAILED', FailureStage: 'HOST_LAUNCH', NativeErrorCode: error.code ?? null,
      Outcome: OUTCOME_FAILED, TerminationReason: 'START_FAILED' };
    finalize(OUTCOME_FAILED, 'START_FAILED', 'START_FAILED');
  });
  let pipeDeadline;
  let inheritedPipes = false;
  raw.once('exit', () => {
    pipeDeadline = setTimeout(() => {
      inheritedPipes = true;
      raw.stdout.destroy();
      raw.stderr.destroy();
    }, 250);
    pipeDeadline.unref();
  });
  raw.once('close', async (code, signalCode) => {
    clearTimeout(pipeDeadline);
    child.exitCode = code ?? 1;
    child.signalCode = signalCode;
    if (!ended) {
      const group = record.ProcessGroupID;
      const survivors = !cleanup && group && groupAlive(group);
      const cleaned = cleanup ? await cleanup : survivors ? await reapSurvivors(group) : Boolean(group && !groupAlive(group));
      const uncertain = inheritedPipes || !cleaned || record.RecoveryRequired;
      record = { ...record, GroupCleanupVerified: cleaned, RecoveryRequired: uncertain };
      const termination = record.TerminationReason ?? (cancelling ? reason : 'PROCESS_EXITED');
      const outcome = uncertain ? OUTCOME_UNKNOWN : cancelling ? OUTCOME_ABORTED : (code === 0 ? OUTCOME_SUCCESS : OUTCOME_FAILED);
      finalize(outcome, termination, record.ErrorCode ?? (uncertain ? 'CLEANUP_FAILED' : null));
    }
    const final = child.processOutcome;
    child.emit('exit', final.ExitCode, signalCode);
    child.emit('close', final.ExitCode, signalCode);
  });
  child.once('close', () => {
    signal?.removeEventListener('abort', aborted);
  });
  return child;
};

export const startLinuxJob = (...args) => startPosixJob('linux', readProcStat, ...args);

export const stopOwnedPosixJobs = async (platform) => Promise.all([...active].filter((child) => child.platform === platform).map((child) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`RECOVERY_REQUIRED: ${platform} job shutdown deadline`)), 10000);
  child.once('close', () => {
    clearTimeout(timer);
    if (child.processOutcome?.RecoveryRequired) reject(failure(child.processOutcome));
    else resolve();
  });
  child.kill();
})));

export const stopOwnedLinuxJobs = () => stopOwnedPosixJobs('linux');

export const recoverOwnedPosixJobs = (platform, identity, { ownershipDirectory: configuredDirectory,
  directory = ownershipDirectory({ ownershipDirectory: configuredDirectory }), kill,
  exists = (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  } } = {}) => {
  let entries;
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
  const recovered = [];
  for (const name of entries.filter((entry) => entry.endsWith('.json'))) {
    const metadata = join(directory, name);
    if (!exists(metadata)) continue;
    let record;
    try {
      record = JSON.parse(readFileSync(metadata, 'utf8'));
    } catch {
      continue;
    }
    if (record.State !== 'RUNNING' || (record.Platform && record.Platform !== platform) ||
      activeHasRecord(metadata)) continue;
    const verify = () => owned(record, identity);
    let outcome;
    let cleaned;
    if (!verify()) {
      outcome = OUTCOME_UNKNOWN;
      cleaned = false;
      record = { ...record, ErrorCode: 'PID_REUSED', FailureStage: 'RECOVERY' };
    } else {
      try { cleaned = terminateGroup(record.ProcessGroupID, { kill, verify }); }
      catch { cleaned = false; }
      outcome = cleaned ? OUTCOME_ABORTED : OUTCOME_UNKNOWN;
      if (!cleaned) record = { ...record, ErrorCode: 'CLEANUP_FAILED', FailureStage: 'RECOVERY' };
    }
    record = { ...record, State: 'EXITED', TerminationReason: 'CONTROLLER_LOST', Outcome: outcome,
      CleanupVerified: false, GroupCleanupVerified: cleaned, RecoveryRequired: !cleaned, RecoveredAt: new Date().toISOString() };
    persist(metadata, record);
    recovered.push(record);
  }
  return recovered;
};

const activeHasRecord = (metadata) => [...active].some((child) => child.metadataPath === metadata);

export const recoverOwnedLinuxJobs = ({ read, ...options } = {}) =>
  recoverOwnedPosixJobs('linux', (pid) => readProcStat(pid, read), options);
