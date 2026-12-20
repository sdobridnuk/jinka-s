// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import spawn from 'cross-spawn';
import { execFile, spawn as nativeSpawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { distributionInfo, verifiedPlatform } from './distribution/installed.js';

const defaultHost = () => distributionInfo() ?
  join(verifiedPlatform().assetRoot, 'runtime', 'bin', 'JinkaJobHost.exe') :
  fileURLToPath(new URL('../runtime/bin/JinkaJobHost.exe', import.meta.url));
const defaultOwnership = fileURLToPath(new URL('../runtime/process-ownership/', import.meta.url));
const validated = new Map();
const active = new Set();
export const stopOwnedWindowsJobs = async () => {
  await Promise.all([...active].map((child) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('RECOVERY_REQUIRED: JobHost shutdown deadline')), 10000);
    child.once('close', () => {
      clearTimeout(timer);
      if (child.processOutcome?.RecoveryRequired) reject(failure(child.processOutcome)); else resolve();
    });
    child.kill();
  })));
};
const quote = (value) => `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
const failure = (record) => Object.assign(new Error(`JINKA_JOBHOST ${record.ErrorCode} at ${record.FailureStage}`),
  record, { code: record.ErrorCode, category: record.ErrorCode, processOutcome: record });
const save = (path, record) => {
  const fd = openSync(path, 'w');
  try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
};
const validate = (host) => {
  const info = statSync(host);
  const sourceURL = new URL('../native/JinkaJobHost.cs', import.meta.url);
  const key = `${info.mtimeMs}:${info.size}:${statSync(sourceURL).mtimeMs}:${statSync(`${host}.build.json`).mtimeMs}`;
  if (validated.get(host) === key) return;
  const bytes = readFileSync(host);
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : bytes.length;
  if (bytes.toString('ascii', 0, 2) !== 'MZ' || pe + 6 > bytes.length ||
    bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664 || process.arch !== 'x64') {
    throw new Error('JOBHOST_INCOMPATIBLE');
  }
  const receipt = JSON.parse(readFileSync(`${host}.build.json`, 'utf8').replace(/^\uFEFF/, ''));
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const source = readFileSync(sourceURL);
  if (receipt.ProtocolVersion !== 1 || receipt.Architecture !== 'x64' ||
    receipt.ExecutableSHA256 !== digest(bytes) || receipt.SourceSHA256 !== digest(source)) throw new Error('JOBHOST_BUILD_MISMATCH');
  const probe = spawnSync(host, ['probe'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (probe.error || probe.status !== 0 || probe.stdout.trim() !== 'JINKA_JOBHOST/1 x64') throw new Error('JOBHOST_UNUSABLE');
  validated.set(host, key);
};

const inspect = promisify(execFile);
const safeExecutionID = /^[\w-]{1,128}$/;
const identityFields = ['ProcessID', 'ProcessCreatedAt', 'HostProcessID', 'HostCreatedAt', 'ParentProcessID', 'ParentCreatedAt'];
const identityStatus = async (host, pid, createdAt) => {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(Date.parse(createdAt))) return 'UNKNOWN';
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH' ? 'ABSENT' : 'UNKNOWN'; }
  try {
    const { stdout } = await inspect(host, ['inspect', String(pid)], { windowsHide: true, timeout: 3000 });
    const observed = JSON.parse(stdout);
    if (observed.ProcessID !== pid || !Number.isFinite(Date.parse(observed.CreatedAt))) return 'UNKNOWN';
    return observed.CreatedAt === createdAt ? 'ALIVE' : 'REUSED_PID';
  } catch { return 'UNKNOWN'; }
};

export const recoverWindowsJob = async (expected = {}, options = {}) => {
  const { ExecutionID, JobID } = expected;
  const blocked = (Reason) => ({ State: 'RECOVERY_REQUIRED', Reason, ExecutionID, JobID });
  if (!safeExecutionID.test(ExecutionID ?? '') || !/^[a-f0-9-]{36}$/.test(JobID ?? '')) return blocked('INVALID_JOB_IDENTITY');
  const directory = options.ownershipDirectory ?? process.env.JINKA_PROCESS_OWNERSHIP_DIR ?? defaultOwnership;
  let events;
  const host = options.jobHostPath ?? defaultHost();
  try {
    const raw = await readFile(join(directory, ExecutionID + '.json.jsonl'), 'utf8');
    if (!raw.endsWith('\n')) return blocked('TORN_OWNERSHIP_JOURNAL');
    events = raw.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    if (events.some((record) => record?.ProtocolVersion !== 1 || record.ExecutionID !== ExecutionID ||
      record.JobID !== JobID || !['CREATED', 'STARTING', 'ASSIGNED', 'RUNNING', 'STOPPING', 'EXITED'].includes(record.State) ||
      identityFields.some((field) => expected[field] != null && record[field] != null && expected[field] !== record[field]))) {
      return blocked('JOB_IDENTITY_MISMATCH');
    }
    validate(host);
  } catch { return blocked('OWNERSHIP_EVIDENCE_UNAVAILABLE'); }
  const last = events.at(-1);
  if (identityFields.some((field) => expected[field] != null && expected[field] !== last[field]) ||
    identityFields.some((field) => events.some((record) => record[field] != null && record[field] !== last[field]))) {
    return blocked('JOB_IDENTITY_MISMATCH');
  }
  const [worker, owner, controller] = await Promise.all([
    last.ProcessID === null ? 'NEVER_CREATED' : identityStatus(host, last.ProcessID, last.ProcessCreatedAt),
    identityStatus(host, last.HostProcessID, last.HostCreatedAt),
    identityStatus(host, last.ParentProcessID, last.ParentCreatedAt)
  ]);
  const identities = { Worker: worker, JobHost: owner, Controller: controller };
  if (worker === 'ALIVE' || owner === 'ALIVE') return { ...blocked('OWNED_JOB_STILL_ACTIVE'), Identities: identities };
  const gone = (identity) => identity === 'ABSENT' || identity === 'REUSED_PID';
  const terminal = last.State === 'EXITED' && last.CleanupVerified === true && last.RecoveryRequired === false;
  const kernelCleanup = last.State !== 'EXITED' && events.some((record) => record.State === 'ASSIGNED') &&
    gone(controller) && gone(worker) && gone(owner);
  if (!(terminal && (gone(worker) || worker === 'NEVER_CREATED') && gone(owner)) && !kernelCleanup) {
    return { ...blocked('JOB_CLEANUP_UNVERIFIED'), Identities: identities };
  }
  const proof = terminal ? 'JOBHOST_TERMINAL_RECEIPT' : 'JOBHOST_KILL_ON_CLOSE';
  return { State: 'CONFIRMED_LOST', Reason: proof, ExecutionID, JobID, Identities: identities,
    Outcome: { ...last, State: 'EXITED', TerminationReason: terminal ? last.TerminationReason : 'CONTROLLER_LOST',
      CleanupVerified: true, RecoveryRequired: false, RecoveryVerification: proof } };
};

export const startWindowsJob = (command, args, signal, dir, executionID, options = {}) => {
  const host = options.jobHostPath ?? defaultHost();
  const jobID = randomUUID();
  let record = { ProtocolVersion: 1, ExecutionID: executionID, JobID: jobID, State: 'CREATED',
    ProcessID: null, FailureStage: 'HOST_LAUNCH', ErrorCode: null, NativeErrorCode: null,
    TerminationReason: null, CleanupVerified: true, RecoveryRequired: false, ExitCode: null };
  if (typeof executionID !== 'string' || !safeExecutionID.test(executionID)) throw failure({ ...record, ErrorCode: 'START_FAILED', FailureStage: 'IDENTITY' });
  const metadata = join(options.ownershipDirectory ?? process.env.JINKA_PROCESS_OWNERSHIP_DIR ?? defaultOwnership, `${executionID}.json`);
  try {
    mkdirSync(dirname(metadata), { recursive: true });
    const claim = openSync(metadata, 'wx'); closeSync(claim);
    save(metadata, record);
  } catch (error) {
    throw failure({ ...record, State: 'EXITED', ErrorCode: 'START_FAILED', FailureStage: 'METADATA_CREATE',
      NativeErrorCode: error.code ?? null, TerminationReason: 'START_FAILED' });
  }
  try { validate(host); } catch (error) {
    record = { ...record, State: 'EXITED', ErrorCode: 'START_FAILED', NativeErrorCode: error.code ?? null,
      TerminationReason: 'START_FAILED' };
    save(metadata, record); throw failure(record);
  }
  const parsed = spawn._parse(command, args, { cwd: dir });
  const shell = process.env.ComSpec || 'cmd.exe';
  const application = options.shell ? spawn._parse(shell, [], { cwd: dir }).file ?? shell :
    parsed.file ? spawn._parse(parsed.command, [], { cwd: dir }).file ?? parsed.command : command;
  const line = options.shell ? `${quote(application)} /d /s /c "${command}"` : parsed.file ? parsed.options.windowsVerbatimArguments ?
    [quote(application), ...parsed.args].join(' ') : [application, ...parsed.args].map(quote).join(' ') :
    [command, ...args].map(quote).join(' ');
  const reason = () => signal?.reason?.name === 'TimeoutError' ? 'TIMED_OUT' : 'ABORTED';
  const raw = nativeSpawn(host, ['run', String(process.pid), jobID, executionID, metadata,
    dir || process.cwd(), application, line, String(options.graceMs ?? 300), options.testFault ?? '',
    signal?.aborted ? reason() : ''], { stdio: 'pipe', windowsHide: true, env: options.env });
  const child = new EventEmitter();
  child.completed = new Promise((resolve) => child.once('close', () => resolve(child.processOutcome)));
  active.add(child);
  Object.assign(child, { stdin: raw.stdin, stdout: raw.stdout, stderr: raw.stderr, pid: raw.pid,
    spawnfile: command, spawnargs: [command, ...args], exitCode: null, signalCode: null,
    containment: 'job-object', executionID, jobID, metadataPath: metadata });
  child.stdin.on('error', () => {});
  let readyResolve, readyReject, ended = false, cancelling = false, cancelTimer, escalation;
  child.ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.ready.catch(() => {});
  const read = () => {
    try {
      let content;
      try {
        const journal = readFileSync(`${metadata}.jsonl`, 'utf8');
        const complete = journal.slice(0, journal.lastIndexOf('\n') + 1).trimEnd();
        content = complete.slice(complete.lastIndexOf('\n') + 1);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        content = readFileSync(metadata, 'utf8');
      }
      const next = JSON.parse(content);
      if (next.ProtocolVersion === 1 && next.ExecutionID === executionID && next.JobID === jobID) record = next;
    } catch { child.processOutcome = record; }
    child.processOutcome = record;
    if (record.State === 'RUNNING' || record.ExitCode !== null) readyResolve(record);
    return record;
  };
  const poll = setInterval(read, 20);
  const cancel = () => {
    if (ended || cancelling) return;
    cancelling = true;
    escalation = setTimeout(() => { if (raw.exitCode === null && raw.signalCode === null) raw.kill(); }, 6500);
    const attempt = () => {
      if (ended) return;
      const helper = nativeSpawn(host, ['signal', jobID, reason()], { stdio: 'ignore', windowsHide: true });
      helper.on('error', () => {});
      helper.on('close', (code) => { if (code !== 0 && !ended) cancelTimer = setTimeout(attempt, 30); });
    };
    attempt();
  };
  child.kill = () => { cancel(); return true; };
  if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
  let launchError = null;
  raw.on('error', (error) => { launchError = error; });
  let ownerReleased = false, releaseFailed = false;
  const releaseOwner = () => {
    read(); ownerReleased = true;
    if (record.OwnerHandle) {
      const released = spawnSync(host, ['release', String(process.pid), record.OwnerHandle, jobID],
        { stdio: 'ignore', timeout: 5000, windowsHide: true });
      releaseFailed = Boolean(released.error || released.status !== 0);
    }
  };
  raw.once('exit', releaseOwner);
  raw.once('exit', () => clearTimeout(escalation));
  raw.once('close', (hostCode, hostSignal) => {
    active.delete(child);
    ended = true; clearInterval(poll); clearTimeout(cancelTimer); clearTimeout(escalation); signal?.removeEventListener('abort', cancel);
    read();
    if (record.State !== 'EXITED' || launchError) {
      record = { ...record, State: 'EXITED', FailureStage: launchError ? 'HOST_LAUNCH' : 'HOST_LOST',
        ErrorCode: launchError ? 'START_FAILED' : 'RECOVERY_REQUIRED', NativeErrorCode: launchError?.code ?? null,
        TerminationReason: launchError ? 'START_FAILED' : 'RECOVERY_REQUIRED',
        CleanupVerified: Boolean(launchError), RecoveryRequired: !launchError };
    }
    if (!ownerReleased) releaseOwner();
    if (!record.ErrorCode && (record.CleanupVerified !== true || record.RecoveryRequired !== false ||
      !['PROCESS_EXITED', 'ABORTED', 'TIMED_OUT', 'CONTROLLER_LOST'].includes(record.TerminationReason) ||
      (record.TerminationReason === 'PROCESS_EXITED' && (!Number.isInteger(record.ExitCode) || !Number.isInteger(record.ProcessID))))) {
      record = { ...record, ErrorCode: 'RECOVERY_REQUIRED', FailureStage: 'HOST_PROTOCOL',
        TerminationReason: 'RECOVERY_REQUIRED', CleanupVerified: false, RecoveryRequired: true };
    }
    if (releaseFailed) record = { ...record, ErrorCode: 'CLEANUP_FAILED', FailureStage: 'OWNER_RELEASE',
      TerminationReason: 'RECOVERY_REQUIRED', CleanupVerified: false, RecoveryRequired: true };
    try {
      const fd = openSync(`${metadata}.jsonl`, 'a');
      try { writeFileSync(fd, `${JSON.stringify(record)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    } catch {
      record = { ...record, ErrorCode: 'CLEANUP_FAILED', FailureStage: 'METADATA_WRITE',
        TerminationReason: 'RECOVERY_REQUIRED', CleanupVerified: false, RecoveryRequired: true };
    }
    try { save(metadata, record); } catch { child.processOutcome = record; }
    child.processOutcome = record;
    child.exitCode = record.ExitCode ?? hostCode ?? 1; child.signalCode = hostSignal;
    if (record.ErrorCode) { const error = failure(record); readyReject(error); child.emit('error', error); }
    else readyResolve(record);
    child.emit('exit', child.exitCode, hostSignal);
    child.emit('close', child.exitCode, hostSignal);
  });
  return child;
};
