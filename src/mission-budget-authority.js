// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const AUTHORITY_VERSION = 1;
const fail = (code, message) => { const error = new Error(`${code}: ${message ?? code}`); error.code = code; return error; };
const digest = (path) => createHash('sha256').update(resolve(path)).digest('hex');

export const defaultAuthorityPath = (platform = process.platform, env = process.env, home = homedir()) =>
  platform === 'win32'
    ? join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Jinka', 'authority.json')
    : join(env.XDG_STATE_HOME ?? join(home, '.local', 'state'), 'jinka', 'authority.json');

export const authorityDescriptor = ({ installationID, budgetID, policyVersion, ledgerPath, configPath,
  metadataPath = null, controllerPID = null, controllerStartedAt = null, now = () => new Date().toISOString() }) => {
  if (typeof installationID !== 'string' || !installationID) throw fail('BUDGET_AUTHORITY_INVALID', 'installationID');
  if (typeof budgetID !== 'string' || !budgetID) throw fail('BUDGET_AUTHORITY_INVALID', 'budgetID');
  if (!Number.isSafeInteger(policyVersion) || policyVersion < 1) throw fail('BUDGET_AUTHORITY_INVALID', 'policyVersion');
  return Object.freeze({ Version: AUTHORITY_VERSION, Managed: true, InstallationID: installationID, BudgetID: budgetID,
    PolicyVersion: policyVersion, LedgerPathHash: digest(ledgerPath), ConfigPathHash: digest(configPath),
    MetadataPath: metadataPath ? resolve(metadataPath) : null,
    ControllerPID: Number.isSafeInteger(controllerPID) ? controllerPID : null,
    ControllerStartedAt: typeof controllerStartedAt === 'string' ? controllerStartedAt : null, UpdatedAt: now() });
};

export const readAuthority = async (path) => {
  if (!path) return null;
  let raw;
  try { raw = await readFile(path, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw fail('BUDGET_POLICY_UNVERIFIABLE', `authority ${error.code}`);
  }
  let value;
  try { value = JSON.parse(raw); } catch { throw fail('BUDGET_POLICY_UNVERIFIABLE', 'authority json'); }
  if (!value || value.Version !== AUTHORITY_VERSION || value.Managed !== true ||
    typeof value.BudgetID !== 'string' || !Number.isSafeInteger(value.PolicyVersion) ||
    typeof value.LedgerPathHash !== 'string') {
    throw fail('BUDGET_POLICY_UNVERIFIABLE', 'authority shape');
  }
  return Object.freeze(value);
};

export const writeAuthority = async (path, descriptor) => {
  if (!path) throw fail('BUDGET_AUTHORITY_INVALID', 'path');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(descriptor, null, 2)}\n`, { mode: 0o600 });
  return descriptor;
};

export const clearAuthority = async (path) => { if (path) await rm(path, { force: true }); };
