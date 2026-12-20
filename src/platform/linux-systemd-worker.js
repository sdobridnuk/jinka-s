// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { requireDisk } from '../disk-reserve.js';
import { writeSynced } from '../mission-durable-io.js';

const exec = promisify(execFile);
const identifier = /^[a-f0-9]{32}$/;
const invocationID = /^(?!0{32}$)[a-f0-9]{32}$/;
const prefix = 'jinka-v2-worker-';
const systemctl = '/usr/bin/systemctl';
export const candidateCodexAppArmor = 'jinka-v3-candidate-codex-worker';
const journalMissing = error => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

const syncDirectory = async path => {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
};

const trusted = async (path, directory) => {
  const stat = await lstat(path);
  if (stat.uid !== 0 || (stat.mode & 0o022) !== 0 || !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error('UNTRUSTED_SYSTEMD_WORKER_INPUT');
  }
};

const verifyEmpty = async unit => {
  const { stdout } = await exec(systemctl, ['show', unit, '-p', 'ActiveState', '-p', 'MainPID', '-p', 'LoadState'],
    { timeout: 5000 });
  if (!/^LoadState=not-found$/m.test(stdout) &&
      (!/^MainPID=0$/m.test(stdout) || !/^ActiveState=(inactive|failed)$/m.test(stdout))) return false;
  const file = join('/sys/fs/cgroup/system.slice', unit, 'cgroup.events');
  const cgroup = await readFile(file, 'utf8').catch(journalMissing);
  return cgroup === null || /^populated 0$/m.test(cgroup);
};

const activeWorker = async (unit, rootDirectory, launchToken, signal, loopbackOnly = false, sandboxProfile) => {
  const cgroup = '/system.slice/' + unit;
  const expected = {
    Id: unit, LoadState: 'loaded', ActiveState: 'active', SubState: 'running', DynamicUser: 'yes', PrivateNetwork: 'yes',
    NoNewPrivileges: 'yes', KillMode: 'control-group',
    ProtectSystem: 'strict', Restart: 'no', CPUQuotaPerSecUSec: '250ms',
    RootDirectory: rootDirectory, TasksMax: '24', MemoryMax: '134217728', MemorySwapMax: '0', ControlGroup: cgroup
  };
  if (loopbackOnly) Object.assign(expected, {
    IPAddressAllow: '127.0.0.0/8 ::1/128', IPAddressDeny: '0.0.0.0/0 ::/0'
  });
  if (sandboxProfile) Object.assign(expected, {
    AppArmorProfile: sandboxProfile, CapabilityBoundingSet: '', ProcSubset: 'all', ProtectProc: 'invisible',
    ProtectKernelTunables: 'yes', RestrictNamespaces: 'ipc net mnt pid user'
  });
  const { stdout } = await exec(systemctl, ['show', unit,
    ...[...Object.keys(expected), 'InvocationID', 'MainPID', 'Environment', 'RestrictAddressFamilies'].flatMap(key => ['-p', key])],
  { timeout: 1000, signal }).catch(error => {
    if (/^LoadState=not-found$/m.test(error.stdout ?? '')) return { stdout: error.stdout };
    throw error;
  });
  const actual = Object.fromEntries(stdout.trim().split('\n').map(line => {
    const equals = line.indexOf('=');
    return [line.slice(0, equals), line.slice(equals + 1)];
  }));
  for (const key of ['IPAddressAllow', 'IPAddressDeny', 'RestrictAddressFamilies']) {
    if (actual[key]) actual[key] = actual[key].trim().split(/\s+/).sort().join(' ');
  }
  expected.RestrictAddressFamilies = sandboxProfile ? 'AF_INET AF_NETLINK AF_UNIX' :
    loopbackOnly ? 'AF_INET AF_UNIX' : 'AF_UNIX';
  const pid = Number(actual.MainPID);
  if (Object.entries(expected).some(([key, value]) => actual[key] !== value) ||
      !actual.Environment?.split(/\s+/).includes('JINKA_WORKER_LAUNCH=' + launchToken) ||
      !invocationID.test(actual.InvocationID ?? '') || !Number.isSafeInteger(pid) || pid <= 1) return null;
  const member = await readFile('/proc/' + pid + '/cgroup', { encoding: 'utf8', signal }).catch(journalMissing);
  if (!member?.split('\n').includes('0::' + cgroup)) return null;
  if (sandboxProfile) {
    const [label, status] = await Promise.all(['attr/current', 'status'].map(path =>
      readFile('/proc/' + pid + '/' + path, { encoding: 'utf8', signal }).catch(journalMissing)));
    if (label?.trim() !== sandboxProfile + ' (enforce)' || !/^CapEff:\s+0+$/m.test(status ?? '') ||
        !/^CapBnd:\s+0+$/m.test(status ?? '')) return null;
  }
  if (loopbackOnly) {
    const filter = await exec('/usr/sbin/bpftool', ['cgroup', 'show', '/sys/fs/cgroup' + cgroup, 'effective'],
      { timeout: 1000, signal });
    if (!/\bcgroup_inet_ingress\s+sd_fw_ingress\b/.test(filter.stdout) ||
        !/\bcgroup_inet_egress\s+sd_fw_egress\b/.test(filter.stdout)) return null;
  }
  return { Unit: unit, InvocationID: actual.InvocationID, MainPID: pid };
};

// Inspect an already staged, root-owned Codex executor. This does not start a unit.
export const inspectSystemdCodexWorker = async ({ unit, rootDirectory, launchToken, expectedInvocation, sandboxProfile, signal }) => {
  if (process.platform !== 'linux' || process.getuid() !== 0 ||
      !/^jinka-v3-routing-worker-[A-Za-z0-9]{6}\.service$/.test(unit ?? '') || !isAbsolute(rootDirectory) ||
      !/^[a-f0-9]{32}$/.test(launchToken ?? '') || !invocationID.test(expectedInvocation ?? '') ||
      (sandboxProfile !== undefined && sandboxProfile !== candidateCodexAppArmor)) {
    throw new Error('CODEX_WORKER_OS_ATTESTATION_SCOPE');
  }
  await trusted(rootDirectory, true);
  const live = await activeWorker(unit, rootDirectory, launchToken, signal, true, sandboxProfile);
  return live?.InvocationID === expectedInvocation ? live : null;
};

// Check the transient Worker invocation immediately before each systemd operation.
export function codexWorkerLifecycle(options) {
  const { unit } = options;
  if (process.platform !== 'linux' || process.getuid() !== 0 ||
      !/^jinka-v3-routing-worker-[A-Za-z0-9]{6}\.service$/.test(unit)) throw new Error('CODEX_WORKER_OS_ATTESTATION_SCOPE');
  const inspect = async signal => {
    const row = await inspectSystemdCodexWorker({ ...options, signal });
    if (!row) throw new Error('CODEX_BROKER_INVOCATION_CHANGED');
    return row;
  };
  const frozen = async signal => {
    const row = await inspect(signal);
    const events = await readFile(join('/sys/fs/cgroup/system.slice', unit, 'cgroup.events'), 'utf8');
    if (!/^frozen 1$/m.test(events) || !/^populated 1$/m.test(events)) throw new Error('CODEX_WORKER_NOT_FROZEN');
    return row.MainPID;
  };
  const empty = async () => {
    if (!await verifyEmpty(unit)) throw new Error('MODEL_WORKER_RELEASE_UNCERTAIN');
    return { Empty: true };
  };
  return {
    frozen, empty,
    async freeze(signal) {
      const row = await inspect(signal);
      await exec(systemctl, ['freeze', unit], { timeout: 5000, signal });
      if (await frozen(signal) !== row.MainPID) throw new Error('CODEX_BROKER_INVOCATION_CHANGED');
      return row.MainPID;
    },
    async release(signal) {
      if (!await verifyEmpty(unit)) {
        await inspect(signal);
        await exec(systemctl, ['stop', unit], { timeout: 4500, signal });
      }
      return empty();
    }
  };
}

const noProductionConflict = async protectedUnits => {
  if (!protectedUnits.length) return;
  const services = await exec(systemctl, ['list-units', '--type=service', '--state=running,activating',
    '--no-legend', '--plain', ...protectedUnits], { timeout: 5000 });
  if (services.stdout.trim()) throw new Error('PROTECTED_WORK_ACTIVE');
};

const startOptions = (rootDirectory, input, unit, timeoutSeconds, launchToken) => [
  '--unit', unit, '--wait', '--pipe', '--quiet',
  ...[
    'Type=exec', `RootDirectory=${rootDirectory}`, 'MountAPIVFS=yes',
    'DynamicUser=yes', 'NoNewPrivileges=yes', 'ProtectSystem=strict',
    'ProtectControlGroups=yes', 'ProtectKernelTunables=yes', 'ProtectKernelModules=yes',
    'ProtectKernelLogs=yes', 'PrivateDevices=yes', 'PrivateNetwork=yes',
    'RestrictAddressFamilies=AF_UNIX', 'RestrictNamespaces=yes', 'RestrictSUIDSGID=yes',
    'LockPersonality=yes', 'CapabilityBoundingSet=', 'ProtectProc=invisible', 'ProcSubset=pid',
    'BindReadOnlyPaths=/usr:/usr', `BindReadOnlyPaths=${input}:/input`,
    'TemporaryFileSystem=/workspace:rw,nosuid,nodev,size=32M,nr_inodes=1024,mode=1777',
    'WorkingDirectory=/workspace', 'Environment=HOME=/workspace TMPDIR=/workspace JINKA_WORKER_LAUNCH=' + launchToken,
    'UMask=0077', 'CPUQuota=25%', 'MemoryMax=128M', 'MemorySwapMax=0', 'TasksMax=24',
    'LimitFSIZE=32M', 'LimitNOFILE=128', 'Nice=15', 'TimeoutStopSec=3s',
    `RuntimeMaxSec=${timeoutSeconds}s`, 'KillMode=control-group', 'OOMPolicy=kill', 'Restart=no'
  ].flatMap(property => ['--property', property]),
  '/usr/bin/python3.12', '-I', '-B', '/input/worker.py'
];

export const systemdWorkerQualification = ({ directory, rootDirectory, protectedUnits = [] }) => {
  if (!Array.isArray(protectedUnits) || protectedUnits.some(unit =>
    typeof unit !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._@*:-]*\.service$/u.test(unit))) {
    throw new Error('PROTECTED_UNITS_INVALID');
  }
  const paths = id => {
    if (!identifier.test(id)) throw new Error('INVALID_SYSTEMD_EXECUTION_ID');
    return { unit: `${prefix}${id}.service`, input: join(directory, 'input', id),
      claim: join(directory, 'claims', `${id}.json`), bound: join(directory, 'claims', `${id}.invocation.json`),
      done: join(directory, 'claims', `${id}.result.json`) };
  };
  const prerequisite = async () => {
    if (process.platform !== 'linux' || process.getuid() !== 0 ||
        !isAbsolute(directory) || !isAbsolute(rootDirectory)) throw new Error('SYSTEMD_QUALIFICATION_OWNER_REQUIRED');
    await trusted(directory, true);
    await trusted(rootDirectory, true);
    await readFile('/sys/fs/cgroup/cgroup.controllers');
    await requireDisk([directory, rootDirectory]);
  };
  const readResult = async file => {
    const data = await readFile(file, 'utf8').catch(journalMissing);
    return data === null ? null : JSON.parse(data);
  };
  const settle = async (file, result) => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeSynced(temporary, JSON.stringify(result), 'wx');
    try { await link(temporary, file); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { await unlink(temporary); }
    await syncDirectory(join(directory, 'claims'));
    return readResult(file);
  };
  const capture = async (id, unit, bound, launchToken, signal) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
    try {
      while (!deadline.aborted) {
        const observed = await activeWorker(unit, rootDirectory, launchToken, deadline);
        if (observed) {
          deadline.throwIfAborted();
          await settle(bound, { ExecutionID: id, ...observed });
          return;
        }
        await delay(50, null, { signal: deadline });
      }
    } catch (error) {
      if (!deadline.aborted) throw error;
    }
  };
  return Object.freeze({
    readiness: async () => {
      await prerequisite();
      await noProductionConflict(protectedUnits);
      return { State: 'READY' };
    },
    run: async (id, { signal, timeoutSeconds = 20, attest = false, requireAttestation = false,
      validateOutput = () => true } = {}) => {
      await prerequisite();
      const { unit, input, claim, bound, done } = paths(id);
      if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 2 || timeoutSeconds > 60) {
        throw new Error('INVALID_SYSTEMD_RUNTIME_LIMIT');
      }
      await noProductionConflict(protectedUnits);
      await trusted(input, true);
      await trusted(join(input, 'worker.py'), false);
      await mkdir(join(directory, 'claims'), { mode: 0o700, recursive: true });
      await requireDisk([input, join(directory, 'claims')], 4096n);
      signal?.throwIfAborted();
      const launchToken = randomUUID();
      try { await writeSynced(claim, JSON.stringify({ id, unit, launchToken }), 'wx'); }
      catch (error) { if (error.code === 'EEXIST') throw new Error('DUPLICATE_SYSTEMD_EXECUTION'); throw error; }
      await syncDirectory(join(directory, 'claims'));
      const args = startOptions(rootDirectory, input, unit, timeoutSeconds, launchToken);
      await requireDisk([directory, rootDirectory, input, join(directory, 'claims')]);
      signal?.throwIfAborted();
      const child = spawn('/usr/bin/systemd-run', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const binding = new AbortController();
      const captured = attest || requireAttestation ?
        capture(id, unit, bound, launchToken, binding.signal).then(() => null, error => error) : null;
      let output = '';
      let overflow = false;
      const consume = chunk => {
        if (output.length + chunk.length > 65536) overflow = true;
        if (!overflow) output += chunk;
      };
      child.stdout.on('data', consume);
      child.stderr.on('data', consume);
      let abortTimer;
      const stop = () => exec(systemctl, ['stop', unit], { timeout: 4000 }).catch(() => null);
      const abort = () => {
        stop();
        abortTimer ??= setInterval(stop, 1000).unref();
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        if (signal?.aborted) abort();
        const code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        binding.abort();
        const captureError = await captured;
        if (captureError) throw captureError;
        const empty = await verifyEmpty(unit);
        const invocation = requireAttestation ? await readResult(bound) : null;
        const successful = code === 0 && !overflow && (!requireAttestation || invocation) && validateOutput(output.trim());
        return settle(done, { ExecutionID: id, Unit: unit, ExitCode: code, Empty: empty,
          State: !empty ? 'RECOVERY_REQUIRED' : signal?.aborted ? 'ABORTED' : successful ? 'SUCCESS' : 'FAILED',
          ...(requireAttestation && { InvocationID: invocation?.InvocationID ?? null }),
          Output: overflow ? null : output.trim() });
      } finally {
        binding.abort();
        clearInterval(abortTimer);
        signal?.removeEventListener('abort', abort);
      }
    },
    inspect: async (id, { signal } = {}) => {
      await prerequisite();
      const { unit, claim, bound, done } = paths(id);
      const hold = () => ({ State: 'HOLD', Reason: 'SYSTEMD_WORKER_INVOCATION_UNVERIFIED' });
      const durable = await readResult(bound);
      if (!durable) return hold();
      await trusted(claim, false);
      await trusted(bound, false);
      const started = await readResult(claim);
      if (started.id !== id || started.unit !== unit || !/^[a-f0-9-]{36}$/.test(started.launchToken ?? '') ||
          durable.ExecutionID !== id || durable.Unit !== unit ||
          await readResult(done)) return hold();
      const live = await activeWorker(unit, rootDirectory, started.launchToken, signal);
      if (!live || live.InvocationID !== durable.InvocationID || live.MainPID !== durable.MainPID || await readResult(done)) {
        return hold();
      }
      return { State: 'READY', ExecutionID: id, Unit: unit, InvocationID: live.InvocationID, ObservedAt: Date.now() };
    },
    recover: async id => {
      await prerequisite();
      const { unit, claim, done } = paths(id);
      if (!await readResult(claim)) throw new Error('UNKNOWN_SYSTEMD_EXECUTION');
      const existing = await readResult(done);
      if (existing && existing.State !== 'RECOVERY_REQUIRED') return existing;
      await exec(systemctl, ['stop', unit], { timeout: 10000 }).catch(() => null);
      const empty = await verifyEmpty(unit);
      if (!empty) throw new Error('SYSTEMD_CGROUP_CLEANUP_UNVERIFIED');
      return existing ? { ...existing, Empty: true, State: 'INTERRUPTED' } :
        settle(done, { ExecutionID: id, Unit: unit, ExitCode: null, Empty: true, State: 'INTERRUPTED', Output: null });
    }
  });
};
