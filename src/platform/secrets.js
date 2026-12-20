// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectPlatform, PLATFORM_WINDOWS } from './detection.js';

const unsafe = (mode) => (mode & 0o077) !== 0;

export const permissionsSafe = (mode) => !unsafe(mode);

const atomicWrite = (file, content, mode = 0o600) => {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(temporary, 'w', mode);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(temporary, mode);
  renameSync(temporary, file);
  chmodSync(file, mode);
};

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`SECRET_STORE_CORRUPT: ${error.code ?? 'PARSE'}`, { cause: error });
  }
};

export const secretFileName = (root) => join(root, 'secrets.json');

export const linuxSecretRoot = (env = process.env) => (
  env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, 'jinka') : join(env.HOME || homedir(), '.config', 'jinka')
);

export const fileSecretStore = ({ root = linuxSecretRoot(), backend = 'file-0600' } = {}) => {
  const file = secretFileName(root);
  const ensure = () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (unsafe(statSync(root).mode & 0o777)) throw new Error('SECRET_DIRECTORY_PERMISSIONS_UNSAFE');
  };
  const read = () => {
    const values = readJson(file);
    if (unsafe(statSync(file).mode & 0o777)) throw new Error('SECRET_FILE_PERMISSIONS_UNSAFE');
    return values;
  };
  return Object.freeze({
    backend,
    location: file,
    readiness: () => {
      try {
        ensure();
        return { Ready: true, Backend: backend, Location: file };
      } catch (error) {
        return { Ready: false, Backend: backend, Location: file, ErrorCode: error.message };
      }
    },
    has: (name) => {
      try {
        return Object.hasOwnProperty.call(read(), name);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    },
    get: (name) => {
      const value = read()[name];
      if (typeof value !== 'string') throw new Error(`SECRET_NOT_FOUND: ${name}`);
      return value;
    },
    names: () => Object.keys(read()).sort(),
    set: (name, value) => {
      if (typeof value !== 'string' || !value) throw new Error('SECRET_VALUE_REQUIRED');
      ensure();
      let current = {};
      try {
        current = read();
      } catch (error) {
        if (error.code !== 'ENOENT' && !String(error.message).startsWith('SECRET_STORE_CORRUPT')) throw error;
      }
      atomicWrite(file, JSON.stringify({ ...current, [name]: value }));
    },
    delete: (name) => {
      const current = read();
      delete current[name];
      atomicWrite(file, JSON.stringify(current));
    }
  });
};

const secretTool = (args, input) => {
  const result = spawnSync('secret-tool', args, { input, encoding: 'utf8', timeout: 5000 });
  if (result.error || result.status !== 0) throw new Error('SECRET_BACKEND_UNAVAILABLE: libsecret');
  return result.stdout.replace(/\n$/, '');
};

export const libsecretStore = () => Object.freeze({
  backend: 'libsecret',
  location: 'org.freedesktop.secrets',
  readiness: () => {
    const probe = spawnSync('secret-tool', ['--version'], { encoding: 'utf8', timeout: 5000 });
    return probe.error || probe.status !== 0
      ? { Ready: false, Backend: 'libsecret', ErrorCode: 'SECRET_BACKEND_UNAVAILABLE' }
      : { Ready: true, Backend: 'libsecret' };
  },
  has: (name) => Boolean(secretTool(['lookup', 'service', 'jinka', 'account', name])),
  get: (name) => {
    const value = secretTool(['lookup', 'service', 'jinka', 'account', name]);
    if (!value) throw new Error(`SECRET_NOT_FOUND: ${name}`);
    return value;
  },
  names: () => [],
  set: (name, value) => {
    if (typeof value !== 'string' || !value) throw new Error('SECRET_VALUE_REQUIRED');
    secretTool(['store', '--label=Jinka', 'service', 'jinka', 'account', name], value);
  },
  delete: (name) => {
    secretTool(['clear', 'service', 'jinka', 'account', name]);
  }
});

export const windowsSecretStore = () => Object.freeze({
  backend: 'windows-dpapi',
  location: 'Windows user credential scope',
  readiness: () => ({ Ready: true, Backend: 'windows-dpapi', Migration: 'DISALLOWED' }),
  has: () => {
    throw new Error('WINDOWS_SECRETS_OPAQUE');
  },
  get: () => {
    throw new Error('WINDOWS_SECRETS_OPAQUE: use the existing Windows provider configuration');
  },
  names: () => [],
  set: () => {
    throw new Error('WINDOWS_SECRETS_OPAQUE: credentials must stay in the Windows credential scope');
  },
  delete: () => {
    throw new Error('WINDOWS_SECRETS_OPAQUE');
  }
});

export const secretStore = ({ platform = process.platform, env = process.env } = {}) => {
  if (detectPlatform(platform) === PLATFORM_WINDOWS) return windowsSecretStore();
  if (env.JINKA_SECRET_BACKEND === 'libsecret') return libsecretStore();
  return fileSecretStore({ root: resolve(env.JINKA_SECRET_DIR || linuxSecretRoot(env)) });
};
