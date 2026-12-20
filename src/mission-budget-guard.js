// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { defaultAuthorityPath, readAuthority } from './mission-budget-authority.js';

const execute = promisify(execFile);
const fail = (code, message) => { const error = new Error(`${code}: ${message ?? code}`); error.code = code; return error; };

const defaultRead = async (path) => {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw fail('BUDGET_POLICY_UNVERIFIABLE', `Cannot verify budget policy: ${error.code}`);
  }
};

const startTime = async (pid, platform) => {
  try {
    if (platform === 'win32') {
      const { stdout } = await execute('powershell', ['-NoProfile', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      { timeout: 5000, windowsHide: true });
      return stdout.trim();
    }
    process.kill(pid, 0);
    return 'UNKNOWN_START';
  } catch (error) {
    if (error.code === 'EPERM') return 'UNKNOWN_START';
    return null;
  }
};

const sameMoment = (left, right) => {
  if (left === 'UNKNOWN_START') return true;
  const a = Date.parse(left); const b = Date.parse(right);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 2000;
};

const defaultAlive = async (pid, startedAt) => {
  if (!Number.isSafeInteger(pid) || pid < 1 || typeof startedAt !== 'string') return false;
  const current = await startTime(pid, process.platform);
  return current !== null && sameMoment(current, startedAt);
};

const inspect = async (configPath, { read, alive }) => {
  const path = resolve(configPath);
  let config;
  try { config = await read(path); } catch (error) {
    throw fail('BUDGET_POLICY_UNVERIFIABLE', `Cannot verify budget policy at ${path}: ${error.code ?? 'read failed'}`);
  }
  if (!config) return null;
  const budget = config.controller?.budgetLedger;
  if (!budget) return { Config: path, Managed: false };
  const metadata = resolve(dirname(path), config.controller?.metadata ?? 'runtime/controller.json');
  const details = await read(metadata).catch(() => null);
  const ControllerLive = details?.PID ? await alive(details.PID, details.StartedAt) : false;
  return { Config: path, Managed: true, BudgetID: budget.BudgetID ?? null, ControllerLive, Metadata: metadata };
};

export const managedBudget = async ({ configPath = null, defaultConfigPath = null,
  read = defaultRead, alive = defaultAlive, authorityPath = defaultAuthorityPath(),
  authorityRead = readAuthority } = {}) => {
  const candidates = [...new Set([configPath, defaultConfigPath].filter(Boolean).map((path) => resolve(path)))];
  if (!candidates.length) throw fail('BUDGET_POLICY_UNVERIFIABLE', 'No configuration path can be verified');
  const inspected = [];
  for (const candidate of candidates) {
    const item = await inspect(candidate, { read, alive });
    if (item) inspected.push(item);
  }
  const authority = authorityRead && authorityPath ? await authorityRead(authorityPath).catch((error) => { throw error; }) : null;
  const managed = inspected.filter((item) => item.Managed);
  const authorityLive = authority?.ControllerPID ? await alive(authority.ControllerPID, authority.ControllerStartedAt) : false;
  return Object.freeze({ Managed: managed.length > 0 || authority?.Managed === true,
    ControllerLive: managed.some((item) => item.ControllerLive) || authorityLive,
    Configs: Object.freeze(inspected), Authority: authority ?? null, AuthorityPath: authorityPath ?? null });
};

export const assertLegacyAllowed = async ({ engine = null, admitted = false,
  configPath = null, defaultConfigPath = null, read = defaultRead, alive = defaultAlive,
  authorityPath = defaultAuthorityPath(), authorityRead = readAuthority } = {}) => {
  if (engine === 'api' && admitted) return Object.freeze({ Allowed: true, Reason: 'EXPLICIT_ADMISSION' });
  const policy = await managedBudget({ configPath, defaultConfigPath, read, alive, authorityPath, authorityRead });
  if (policy.Managed) {
    const error = fail('MANAGED_BUDGET_REQUIRES_CONTROLLER',
      'A managed budget policy is active; paid execution requires the Controller budget admission');
    error.Policy = policy;
    throw error;
  }
  return Object.freeze({ Allowed: true, Reason: 'NOT_CONFIGURED', Policy: policy });
};
export const assertLegacyApiAllowed = assertLegacyAllowed;
