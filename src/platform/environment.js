// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { accessSync, constants, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { detectPlatform, PLATFORM_WINDOWS } from './detection.js';

const pathLookup = (command, env, platform) => {
  const extensions = platform === PLATFORM_WINDOWS
    ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];
  for (const directory of (env.PATH || '').split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
};

export const environmentDiscovery = ({ platform = process.platform, env = process.env,
  read = (path) => readFileSync(path, 'utf8') } = {}) => {
  const kind = detectPlatform(platform);
  const linuxRelease = () => {
    try {
      return Object.fromEntries(read('/etc/os-release').split('\n')
        .filter((line) => line.includes('='))
        .map((line) => {
          const index = line.indexOf('=');
          return [line.slice(0, index), line.slice(index + 1).replace(/^"|"$/g, '')];
        }));
    } catch {
      return {};
    }
  };
  return Object.freeze({
    platform: kind,
    arch: process.arch,
    node: process.version,
    home: env.HOME || env.USERPROFILE || homedir(),
    shell: kind === PLATFORM_WINDOWS ? (env.ComSpec || 'cmd.exe') : (env.SHELL || '/bin/sh'),
    release: kind === PLATFORM_WINDOWS ? { name: 'Windows' } : linuxRelease(),
    command: (name) => pathLookup(name, env, kind),
    has: (name) => pathLookup(name, env, kind) !== null,
    commands: () => Object.fromEntries(['node', 'npm', 'git', 'codex', 'opencode', 'systemctl', 'secret-tool']
      .map((name) => [name, pathLookup(name, env, kind)]))
  });
};
