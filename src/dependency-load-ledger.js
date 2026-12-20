// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const installed = /^(?:[a-z\d_.@-]+\/)*node_modules\/(?:@[a-z\d_.-]+\/)?[a-z\d_.-]+$/iu;
const packagePath = (path) => installed.test(path) && !path.split('/').some((part) => part === '.' || part === '..');
const version = (value) => typeof value === 'string' && /^[0-9][0-9a-z.+-]{0,127}$/iu.test(value);

export const lockedPackages = (lock) => {
  const packages = lock?.packages;
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) return null;
  const entries = Object.entries(packages).filter(([path]) => path.split('/').includes('node_modules'));
  if (entries.length > 4096 || entries.some(([path, entry]) => !packagePath(path) || !version(entry?.version))) return null;
  return new Map(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, entry]) => [path, entry.version]));
};

const unknown = (Reason) => ({ Status: 'UNKNOWN', Reason, SHA256: null, Packages: [] });

const drift = (report) => {
  const entries = report.Lockfile;
  if (!Array.isArray(entries) || entries.length > 4096 || !entries.every((row) => Array.isArray(row) &&
      typeof row[0] === 'string' && packagePath(row[0]) && version(row[1]))) return { Status: 'UNKNOWN' };
  const locked = new Map(entries);
  const observed = new Map(report.Packages.map((row) => [row.Path, row]));
  if (locked.size !== entries.length || observed.size !== report.Packages.length ||
      report.Packages.some((row) => row.LockVersion !== (locked.get(row.Path) ?? null))) return { Status: 'UNKNOWN' };
  const Unobserved = [...locked].filter(([path]) => !observed.has(path))
    .map(([Path, LockVersion]) => ({ Path, LockVersion, Status: 'NOT_OBSERVED' }));
  const Differences = report.Packages.filter(({ LockStatus }) => LockStatus !== 'MATCH')
    .map(({ Path, Version, LockVersion }) => ({ Path, Version, LockVersion, Status: LockVersion ? 'MISMATCH' : 'NOT_IN_LOCKFILE' }));
  return { Status: Differences.length ? 'DRIFT' : 'NO_VERSION_DRIFT_OBSERVED', Differences, Unobserved };
};

export const readDependencyLoadReport = async (path) => {
  try {
    const bytes = await readFile(path);
    const report = JSON.parse(bytes);
    if (report.Version !== 1 || report.Scope !== 'MAIN_PROCESS' || !Array.isArray(report.Packages)) {
      return unknown('INVALID_REPORT');
    }
    if (report.Status === 'UNKNOWN') return unknown('INCOMPLETE_OBSERVATION');
    if (report.Status !== 'OBSERVED' || report.Reason !== null || !report.Packages.every((row) => row &&
      typeof row.Path === 'string' && packagePath(row.Path) && typeof row.Name === 'string' && version(row.Version) &&
      (row.LockVersion === null || typeof row.LockVersion === 'string') && row.LockStatus ===
        (row.LockVersion === null ? 'UNKNOWN' : row.LockVersion === row.Version ? 'MATCH' : 'MISMATCH'))) {
      return unknown('INVALID_REPORT');
    }
    return { Version: report.Version, Scope: report.Scope, Status: report.Status, Reason: report.Reason,
      Packages: report.Packages, Drift: drift(report), SHA256: createHash('sha256').update(bytes).digest('hex') };
  } catch { return unknown('REPORT_UNAVAILABLE'); }
};
