// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFileSync } from 'node:child_process';
import { recoverOwnedPosixJobs, startPosixJob, stopOwnedPosixJobs } from './linux-job.js';

const runPS = (args) => execFileSync('ps', args, { encoding: 'utf8', timeout: 3000,
  env: { ...process.env, LC_ALL: 'C' } }).trim();

export const psStartTime = (pid, run = runPS) => {
  const value = run(['-p', String(pid), '-o', 'lstart=']);
  if (!value) throw new Error('PS_IDENTITY_MISSING');
  return value;
};

const identity = (pid, run = runPS) => {
  const match = run(['-p', String(pid), '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart='])
    .trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
  if (!match) throw new Error('PS_IDENTITY_MISSING');
  return { pid: Number(match[1]), group: Number(match[2]), startTime: match[3] };
};

export const startMacosJob = (...args) => startPosixJob('macos', identity, ...args);
export const stopOwnedMacosJobs = () => stopOwnedPosixJobs('macos');
export const recoverOwnedMacosJobs = ({ run, ...options } = {}) =>
  recoverOwnedPosixJobs('macos', (pid) => identity(pid, run), options);
