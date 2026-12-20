// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { recoverWindowsJob, startWindowsJob, stopOwnedWindowsJobs } from '../windows-job.js';
import { recoverOwnedLinuxJobs, startLinuxJob, stopOwnedLinuxJobs } from './linux-job.js';
import { recoverOwnedMacosJobs, startMacosJob, stopOwnedMacosJobs } from './macos-job.js';
import { detectPlatform, PLATFORM_MACOS, PLATFORM_WINDOWS } from './detection.js';
import { inspectSystemdCodexWorker, systemdWorkerQualification } from './linux-systemd-worker.js';

export const windowsProcessHost = ({ options = {} } = {}) => Object.freeze({
  platform: 'windows',
  containments: Object.freeze(['job-object', 'none']),
  defaultContainment: 'job-object',
  start: (command, args, signal, dir, executionID, call = {}) => startWindowsJob(command, args, signal, dir, executionID, { ...options, ...call }),
  stopAll: () => stopOwnedWindowsJobs(),
  recover: (expected) => recoverWindowsJob(expected, options)
});

export const linuxProcessHost = ({ options = {} } = {}) => Object.freeze({
  platform: 'linux',
  containments: Object.freeze(['process-group', 'none']),
  defaultContainment: 'process-group',
  start: (command, args, signal, dir, executionID, call = {}) => startLinuxJob(command, args, signal, dir, executionID, { ...options, ...call }),
  stopAll: () => stopOwnedLinuxJobs(),
  recover: (recovery = {}) => recoverOwnedLinuxJobs({ ...options, ...recovery }),
  qualifySystemdWorker: systemdWorkerQualification,
  inspectSystemdCodexWorker
});

export const macosProcessHost = ({ options = {} } = {}) => Object.freeze({
  platform: 'macos',
  containments: Object.freeze(['process-group', 'none']),
  defaultContainment: 'process-group',
  start: (command, args, signal, dir, executionID, call = {}) => startMacosJob(command, args, signal, dir, executionID, { ...options, ...call }),
  stopAll: () => stopOwnedMacosJobs(),
  recover: (recovery = {}) => recoverOwnedMacosJobs({ ...options, ...recovery })
});

export const processHost = ({ platform = process.platform, options = {} } = {}) => {
  const kind = detectPlatform(platform);
  if (kind === PLATFORM_WINDOWS) return windowsProcessHost({ options });
  if (kind === PLATFORM_MACOS) return macosProcessHost({ options });
  return linuxProcessHost({ options });
};
