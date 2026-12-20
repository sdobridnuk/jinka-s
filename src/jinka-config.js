// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { profileDisabled } from './model-execution-policy.js';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Ajv from 'ajv';
import { modelTierResolver } from './model-tier-resolver.js';

const ajv = new Ajv();
const schema = JSON.parse(readFileSync(new URL('../config/jinka.schema.json', import.meta.url), 'utf8'));
const validateSchema = ajv.compile(schema);

const read = async (path, seen = new Set()) => {
  const file = resolve(path);
  if (seen.has(file)) throw new Error(`Circular Jinka config: ${file}`);
  seen.add(file);
  const config = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!config.extends) return config;
  const base = await read(resolve(dirname(file), config.extends), seen);
  return { ...base, ...config, runtime: { ...base.runtime, ...config.runtime },
    agent: { ...base.agent, ...config.agent }, workers: { ...base.workers, ...config.workers },
    supervisor: { ...base.supervisor, ...config.supervisor } };
};

export const validateJinkaConfig = (config) => {
  if (!validateSchema(config)) throw new Error(`Invalid Jinka JSON schema: ${ajv.errorsText(validateSchema.errors)}`);
  if (config.runtime?.timeZone !== undefined) new Intl.DateTimeFormat('en-GB', { timeZone: config.runtime.timeZone });
  modelTierResolver(config);
  if (!config.runtime || !config.agent || !config.providers || !config.limits || !config.benchmark) {
    throw new Error('Jinka config requires runtime, agent, providers, limits and benchmark');
  }
  for (const name of ['wishes', 'archive', 'logs', 'memory', 'temp', 'protocol', 'pid', 'stop']) {
    if (typeof config.runtime[name] !== 'string' || !config.runtime[name]) throw new Error(`Invalid runtime.${name}`);
  }
  if (!Number.isInteger(config.runtime.threads) || config.runtime.threads < 1 || config.runtime.threads > 16) {
    throw new Error('runtime.threads must be between 1 and 16');
  }
  if (!Array.isArray(config.workers.profileIDs) || typeof config.supervisor.profileID !== 'string') {
    throw new Error('Invalid worker or supervisor profile selection');
  }
  const ids = new Set(config.profiles.map((profile) => profile.ProfileID));
  for (const id of [config.agent.profileID, config.supervisor.profileID, ...config.workers.profileIDs,
    ...(config.supervisor.profileIDs ?? []), ...(config.council.candidateProfileIDs ?? [])]) {
    if (id && !ids.has(id)) throw new Error(`Unknown configured ProfileID: ${id}`);
  }
  if (config.supervisor.profileIDs?.length && config.supervisor.profileIDs[0] !== config.supervisor.profileID) {
    throw new Error('Primary supervisor must be first in supervisor.profileIDs');
  }
  const projectIDs = new Set();
  for (const project of config.projects) {
    if (projectIDs.has(project.ProjectID)) throw new Error(`Duplicate ProjectID: ${project.ProjectID}`);
    projectIDs.add(project.ProjectID);
    for (const id of [project.DefaultWorkerProfile, project.SupervisorProfile]) {
      if (!ids.has(id)) throw new Error(`Unknown project ProfileID: ${id}`);
    }
  }
  if (config.fallback?.enabled !== false) throw new Error('Automatic fallback is not supported');
  const candidate = config.controller?.CandidateGrant;
  if (candidate && (!config.controller.enabled || !config.controller.budgetLedger ||
    config.controller.instanceIdentity !== candidate.ProjectID || config.projects.length!==1 ||
    config.projects[0].ProjectID!==candidate.ProjectID || config.projects[0].IntegrationPolicy!=='ONE_TIME_CANDIDATE' ||
    config.projects[0].DefaultBranch!==candidate.CandidateBranch))
    throw new Error('Candidate grant requires its dedicated Controller and project');
  if (config.commitments?.enabled) {
    const billing = config.commitments.billing ?? 'LOCAL';
    if (!['LOCAL', 'SUBSCRIPTION', 'PAID'].includes(billing)) throw new Error('Invalid commitments.billing');
    if (billing !== 'LOCAL' && !config.commitments.budgetReservationID && !candidate) {
      throw new Error('commitments.budgetReservationID is required for paid billing');
    }
  }
  const forbidden = /^(?:api.?key|secret|password|authorization|access.?token)$/i;
  const scan = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (forbidden.test(key)) throw new Error(`Credential field is not allowed in Jinka config: ${key}`);
      scan(item);
    }
  };
  scan(config);
  return config;
};

export const loadJinkaConfig = async (path) => {
  const config = await read(path);
  const levels = new Map();
  for (const tier of ['L1','L2','L3']) {
    for (const profileID of config.tiers?.[tier] ?? []) {
      if (levels.has(profileID) || !config.profiles.some(profile=>profile.ProfileID===profileID))
        throw new Error('Invalid or duplicate tier profile: '+profileID);
      levels.set(profileID,tier);
    }
  }
  return validateJinkaConfig({ ...config,
    profiles:config.profiles.map(profile=>levels.has(profile.ProfileID) ? {...profile,Tier:levels.get(profile.ProfileID)} : profile),
    InterfaceLanguage: config.InterfaceLanguage ?? 'en-US',
    DocumentationLanguages: config.DocumentationLanguages ?? ['EN', 'RU', 'CN'],
    DocumentationRoot: config.DocumentationRoot ?? 'docs',
    projectOnboarding: config.projectOnboarding ?? { enabled: true, detectGitRoot: true,
      offerRegistration: true, defaultPrompt: 'EN_PROJECT_AUDIT', autoPopulatePrompt: true,
      autoExecute: false, contextLanguages: ['EN', 'RU', 'CN'] },
    council: config.council ?? { enabled: false, participants: [], maxRounds: 3,
      approvalPolicy: 'per-question', spendLimit: null, artifacts: '../runtime/councils' },
    cli: config.cli ?? { enabled: true, outputFormat: 'human', projectScope: 'registered' },
    mcp: config.mcp ?? { enabled: false, transport: 'stdio', projectScope: 'registered', instanceIdentity: 'local' },
    controller: config.controller ?? { enabled: false, instanceIdentity: 'local', metadata: '../runtime/controller.json',
      maxWorkerRuns: null, maxDirectApiRequests: null },
    commitments: config.commitments ?? { enabled: false, billing: 'LOCAL', budgetReservationID: null,
      reviewer: { AgentID: 'integrator', Role: 'REVIEWER' } } });
};

export const selectJinkaProfile = (config, { profileID, tier, role = 'worker', allowL3 = false, reputation = null, authorizedProfiles = null } = {}) => {
  if (profileID) {
    const profile = config.profiles.find((entry) => entry.ProfileID === profileID);
    if (!profile) throw new Error(`Unknown ProfileID: ${profileID}`);
    if (profileDisabled(profile)) throw new Error('ANTHROPIC_EXECUTION_DISABLED');
    if (profile.Enabled === false || profile.AuthStatus !== 'CONFIRMED' || profile.Availability !== 'AVAILABLE') throw new Error(`Profile unavailable: ${profileID}`);
    if (role === 'worker' && config.workers.poolConfigured && !config.workers.profileIDs.includes(profileID)) {
      throw new Error(`Worker profile ineligible: ${profileID}`);
    }
    if (profile.Tier === 'L3' && role !== 'supervisor' && !allowL3) throw new Error('L3 requires explicit authorization');
    return profile;
  }
  return modelTierResolver(config).resolve({ role, tier, allowL3, reputation, authorizedProfiles }).profile;
};
