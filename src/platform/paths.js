// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { detectPlatform, PLATFORM_MACOS, PLATFORM_WINDOWS } from './detection.js';

const windowsRoots = (env) => {
  const { join } = win32;
  const roaming = env.APPDATA || join(env.USERPROFILE || homedir(), 'AppData', 'Roaming');
  const local = env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), 'AppData', 'Local');
  return {
    config: join(roaming, 'Jinka'),
    state: join(local, 'Jinka'),
    runtime: join(local, 'Jinka', 'runtime'),
    cache: join(local, 'Jinka', 'cache')
  };
};

const linuxRoots = (env) => {
  const { join } = posix;
  const home = env.HOME || homedir();
  return {
    config: env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, 'jinka') : join(home, '.config', 'jinka'),
    state: env.XDG_STATE_HOME ? join(env.XDG_STATE_HOME, 'jinka') : join(home, '.local', 'state', 'jinka'),
    runtime: env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'jinka') : join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'jinka', 'runtime'),
    cache: env.XDG_CACHE_HOME ? join(env.XDG_CACHE_HOME, 'jinka') : join(home, '.cache', 'jinka')
  };
};

const macosRoots = (env) => {
  const { join } = posix;
  const home = env.HOME || homedir();
  return {
    config: join(home, 'Library', 'Application Support', 'Jinka'),
    state: join(home, 'Library', 'Application Support', 'Jinka'),
    runtime: join(home, 'Library', 'Application Support', 'Jinka', 'runtime'),
    cache: join(home, 'Library', 'Caches', 'Jinka')
  };
};

export const pathResolver = ({ platform = process.platform, env = process.env } = {}) => {
  const kind = detectPlatform(platform);
  const { join, resolve } = kind === PLATFORM_WINDOWS ? win32 : posix;
  const defaults = kind === PLATFORM_WINDOWS ? windowsRoots(env) : kind === PLATFORM_MACOS ? macosRoots(env) : linuxRoots(env);
  const root = (override, fallback) => resolve(override || fallback);
  const config = root(env.JINKA_CONFIG_DIR, defaults.config);
  const state = root(env.JINKA_STATE_DIR, defaults.state);
  const runtime = root(env.JINKA_RUNTIME_DIR, defaults.runtime);
  const cache = root(env.JINKA_CACHE_DIR, defaults.cache);
  const ownership = root(env.JINKA_PROCESS_OWNERSHIP_DIR, join(state, 'process-ownership'));
  return Object.freeze({
    platform: kind,
    root: () => state,
    config,
    state,
    runtime,
    cache,
    ownership,
    resolve: (...parts) => resolve(state, ...parts),
    configFile: (name = 'jinka.json') => resolve(config, name),
    ensure: (directory, mode = 0o700) => {
      mkdirSync(directory, { recursive: true, mode });
      return statSync(directory);
    }
  });
};
