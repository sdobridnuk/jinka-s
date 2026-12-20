// SPDX-FileCopyrightText: Copyright (c) 2026 Yegor Bugayenko
// SPDX-License-Identifier: MIT

import { assertModelExecution } from './model-execution-policy.js';
import spawn from 'cross-spawn';
import { randomUUID } from 'node:crypto';
import { detectPlatform, PLATFORM_MACOS, PLATFORM_WINDOWS } from './platform/detection.js';
import { processHost } from './platform/process-host.js';

export const normalizeContainment = (platform, value) => {
  const kind = detectPlatform(platform);
  if (kind === PLATFORM_WINDOWS) {
    if (value === undefined) return 'job-object';
    if (!['job-object', 'none'].includes(value)) throw new Error('INVALID_PROCESS_CONTAINMENT');
    return value;
  }
  if (value === undefined) return 'process-group';
  if (value === 'job-object') return 'process-group';
  if (kind === PLATFORM_MACOS && value === 'cgroup-v2') throw new Error('INVALID_PROCESS_CONTAINMENT');
  if (!['process-group', 'cgroup-v2', 'none'].includes(value)) throw new Error('INVALID_PROCESS_CONTAINMENT');
  return value;
};

export const agent = (command, options = {}) => Object.freeze({
  start: (args, signal, dir, executionID = randomUUID()) => {
    assertModelExecution(command.split(/[\\/]/u).at(-1));
    const containment = normalizeContainment(process.platform, options.processContainment);
    if (containment !== 'none') {
      return processHost({ options: { ...options, processContainment: containment } })
        .start(command, args, signal, dir, executionID);
    }
    const child = spawn(command, args, { cwd: dir, signal, stdio: 'pipe', shell: options.shell ?? false, windowsHide: true, env: options.env });
    child.containment = 'none';
    return child;
  },
  command: (args) => [command, ...args].map((a) => (/^[\w./\\:=@%+,~-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(' ')
});
