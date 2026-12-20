// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { spawnSync } from 'node:child_process';

export const parseOpenCodeModels = (output) => [...new Set(String(output ?? '')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(line)))];

export const listOpenCodeModels = ({ run = spawnSync, platform = process.platform } = {}) => {
  const windows = platform === 'win32';
  const result = windows
    ? run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'opencode models'],
      { encoding: 'utf8', timeout: 15000, windowsHide: true })
    : run('opencode', ['models'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (result?.error || result?.status !== 0) return null;
  return parseOpenCodeModels(result.stdout);
};
