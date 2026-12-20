// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { appendSynced, writeSynced } from './mission-durable-io.js';


import { normalizeGovernance, normalizeProviderRoutes, normalizeOwnerUnlimitedModels, ownerUnlimitedModel, governanceSummary, tracksExternally, usageEntry } from './mission-budget-governance.js';
import { deepSeekAdmission, deepSeekRecord, deepSeekWindow } from './mission-deepseek-budget.js';
import { missionDeadline, missionLimitAdmission, missionLimitsUsage, normalizeMissionLimits } from './mission-budget-limits.js';
import { QUOTA_MAX_AGE_MS } from './codex-pro-quota.js';

const execute = promisify(execFile);
const LEDGER_VERSION = 2;
const NANO = 1000000000;
const CAPABILITY = Symbol('jinka.budget.capability');
const DISPATCH = Symbol('jinka.budget.dispatch');
const STATES = new Set(['RESERVED', 'DISPATCHING', 'SENT', 'SETTLED', 'UNKNOWN', 'FAILED', 'RELEASED']);
const TERMINAL = new Set(['SETTLED', 'UNKNOWN', 'FAILED', 'RELEASED']);
const ACTIVE = new Set(['RESERVED', 'DISPATCHING', 'SENT']);
const SUSPECT = new Set(['RESERVED', 'DISPATCHING', 'SENT']);
const BILLING = new Set(['DIRECT_API', 'CLI_SUBSCRIPTION', 'KIMI_CODE_SUBSCRIPTION', 'EXTERNAL_MODEL_EXECUTION', 'LOCAL', 'UNKNOWN']);
const BILLING_ALIASES = Object.freeze({ direct_api: 'DIRECT_API', direct: 'DIRECT_API', cli_subscription: 'CLI_SUBSCRIPTION',
  included_quota: 'CLI_SUBSCRIPTION', subscription: 'CLI_SUBSCRIPTION', kimi_code: 'KIMI_CODE_SUBSCRIPTION',
  local: 'LOCAL', unknown: 'UNKNOWN' });
const normalizeBilling = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (BILLING.has(text.toUpperCase())) return text.toUpperCase();
  return BILLING_ALIASES[text.toLowerCase()] ?? text.toUpperCase();
};
const RESOURCES = new Set(['API_REQUEST', 'WORKER_RUN']);
const SUBSCRIPTION = new Set(['CLI_SUBSCRIPTION', 'KIMI_CODE_SUBSCRIPTION']);
// Technical execution-concurrency includes the separately accounted profile-bound route.
const BOUNDED_WORKER = new Set([...SUBSCRIPTION, 'EXTERNAL_MODEL_EXECUTION']);
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const processStarted = new Date(process.getProcessStartTime?.() ?? Date.now() - process.uptime() * 1000).toISOString();
const identity = (instance) => ({ PID: process.pid, ProcessCreatedAt: processStarted, Instance: instance });
const instanceOf = () => randomUUID();
const stable = (value) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ?
  Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const checksum = (value) => createHash('sha256').update(stable(value)).digest('hex');
const sealed = (value) => ({ ...value, Checksum: checksum(value) });
const fail = (code) => { const error = new Error(code); error.code = code; return error; };
const id = (value, name, nullable = true) => {
  if (nullable && (value === null || value === undefined)) return null;
  const pattern = ['MODEL', 'RUNTIME_MODEL'].includes(name) ? /^[\w:.-]+(?:\/[\w:.-]+)*$/ : /^[\w:.-]+$/;
  if (typeof value !== 'string' || value.length > 160 || !pattern.test(value)) throw fail(`BUDGET_INVALID_${name}`);
  return value;
};
const bounded = (value, name) => { if (!integer(value)) throw fail(`BUDGET_INVALID_${name}`); return value; };
const category = (value) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'OUTCOME_UNKNOWN';
const currency = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) throw fail('BUDGET_INVALID_CURRENCY');
  return value;
};
const provenance = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !/^\S{1,512}$/.test(value)) throw fail('BUDGET_INVALID_PRICING_PROVENANCE');
  return value;
};
const decimal = (value) => {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^\d+(?:\.\d{1,9})?$/.test(text)) throw fail('BUDGET_INVALID_COST');
  const [whole, fraction = ''] = text.split('.');
  const result = Number(BigInt(whole) * BigInt(NANO) + BigInt(fraction.padEnd(9, '0')));
  if (!integer(result)) throw fail('BUDGET_COST_OVERFLOW');
  return result;
};
export const DEFAULT_MISSION_BUDGET_USD = '10.00';
export const normalizeMissionBudgetUSD = (value) => {
  if (typeof value !== 'number' && typeof value !== 'string') throw fail('BUDGET_INVALID_MISSION_AMOUNT');
  return money(decimal(value));
};
const money = (value) => value === null || value === undefined ? null :
  `${Math.floor(value / NANO)}.${String(value % NANO).padStart(9, '0')}`;
const units = (value, legacy) => value === null || value === undefined ? decimal(legacy) : bounded(value, 'COST');
const cap = (value, name) => value === null || value === undefined ? null : bounded(value, name);
const rate = (value, name) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) throw fail(`BUDGET_INVALID_${name}`);
  return value;
};
const scopeLimits = (value = {}) => Object.freeze({
  maxRequests: cap(value.maxRequests, 'MAX_REQUESTS'), maxInputTokens: cap(value.maxInputTokens, 'MAX_INPUT'),
  maxOutputTokens: cap(value.maxOutputTokens, 'MAX_OUTPUT'), maxCost: decimal(value.maxCostUsd ?? value.maxCost)
});
const normalizeDeepSeekApproval = (value) => {
  if (!value || !Object.keys(value.Profiles ?? {}).length) throw fail('DEEPSEEK_APPROVAL_PROFILES_REQUIRED');
  const MaxDurationSeconds = bounded(value.MaxDurationSeconds, 'DEEPSEEK_DURATION');
  const MaxRequestTimeoutSeconds = bounded(value.MaxRequestTimeoutSeconds, 'DEEPSEEK_TIMEOUT');
  if (!MaxDurationSeconds || MaxDurationSeconds > 86400 || !MaxRequestTimeoutSeconds || MaxRequestTimeoutSeconds > 900)
    throw fail('DEEPSEEK_INVALID_APPROVAL_WINDOW');
  return { Profiles: Object.fromEntries(Object.entries(value.Profiles).map(([profile, model]) =>
    [id(profile, 'PROFILE_ID', false), id(model, 'MODEL', false)])), MaxDurationSeconds, MaxRequestTimeoutSeconds,
    AllowTimeOnly: value.AllowTimeOnly === true };
};
const normalizePolicy = (limits) => {
  if (!limits || !integer(limits.maxRequests) || !integer(limits.maxInputTokens) || !integer(limits.maxOutputTokens)) {
    throw fail('BUDGET_LEDGER_LIMITS_REQUIRED');
  }
  if (limits.DeepSeekApproval && (limits.SubscriptionProfileIDs || (limits.Currency ?? 'USD') !== 'USD'))
    throw fail('DEEPSEEK_REQUIRES_DEDICATED_USD_LEDGER');
  const routes = limits.ExecutionProtocols;
  if (routes !== undefined && (limits.ExecutionOnly !== true || !routes || Array.isArray(routes) ||
      !Object.entries(routes).length || Object.entries(routes).some(([key, value]) =>
        !limits.SubscriptionProfileIDs?.includes(key) || !['native','responses'].includes(value)) ||
      limits.SubscriptionProfileIDs.some(key => !Object.hasOwn(routes,key)))) throw fail('EXECUTION_LEDGER_POLICY_INVALID');
  const providers = routes ? [...new Set(Object.values(routes).map(p => p === 'native' ? 'openai' : 'profile_gateway'))] : ['openai'];
  if (limits.ExecutionOnly === true && (limits.maxRequests !== 0 || limits.maxCostUsd !== 0 ||
      limits.maxWorkerRuns !== null || providers.some(p => limits.ProviderConcurrency?.[p] !== 1) ||
      Object.keys(limits.ProviderConcurrency).length !== providers.length || !limits.SubscriptionProfileIDs?.length))
    throw fail('EXECUTION_LEDGER_POLICY_INVALID');
  return { LedgerVersion: LEDGER_VERSION, BudgetID: id(limits.BudgetID ?? 'default', 'BUDGET_ID', false),
    PolicyVersion: bounded(limits.PolicyVersion ?? 1, 'POLICY_VERSION'), ...scopeLimits(limits),
    Currency: currency(limits.Currency ?? 'USD'),
    maxWorkerRuns: cap(limits.maxWorkerRuns, 'MAX_WORKER_RUNS'),
    ...(limits.ExecutionOnly === true ? {ExecutionOnly:true} : {}),
    ...(routes ? {ExecutionProtocols:{...routes}} : {}),
    ...(limits.AdditionalSubscriptionRunMissionID === undefined ? {} : {
      AdditionalSubscriptionRunMissionID:id(limits.AdditionalSubscriptionRunMissionID,'MISSION_ID',false) }),
    maxOutputTokensPerRequest: limits.maxOutputTokensPerRequest === undefined ? null :
      bounded(limits.maxOutputTokensPerRequest, 'MAX_OUTPUT_PER_REQUEST'),
    inputTokensPerByteCeiling: rate(limits.inputTokensPerByteCeiling, 'INPUT_TOKEN_BOUND'),
    EstimatorVersion: id(limits.EstimatorVersion ?? 'bytes-v1', 'ESTIMATOR_VERSION', false),
    ...(limits.ProviderRoutes === undefined ? {} : { ProviderRoutes: normalizeProviderRoutes(limits.ProviderRoutes) }),
    ...(limits.ProviderConcurrency ? { ProviderConcurrency: Object.fromEntries(Object.entries(limits.ProviderConcurrency)
      .map(([route, maximum]) => [id(route, 'MODEL', false), bounded(maximum, 'PROVIDER_CONCURRENCY')])) } : {}),
    Tariffs: limits.Tariffs ?? null,
    ...(limits.OwnerUnlimitedModels === undefined ? {} :
      { OwnerUnlimitedModels: normalizeOwnerUnlimitedModels(limits.OwnerUnlimitedModels) }),
    ...(limits.DeepSeekApproval === undefined ? {} : { DeepSeekApproval: normalizeDeepSeekApproval(limits.DeepSeekApproval) }),
    ...(limits.SubscriptionProfileIDs === undefined ? {} : {
      SubscriptionProfileIDs: limits.SubscriptionProfileIDs.map((profile) => id(profile, 'PROFILE_ID', false))
    }),
    Missions: Object.fromEntries(Object.entries(limits.Missions ?? limits.missions ?? {}).map(([key, value]) =>
      [id(key, 'MISSION_ID', false), scopeLimits(value)])),
    Providers: Object.fromEntries(Object.entries(limits.Providers ?? limits.providers ?? {}).map(([key, value]) =>
      [id(key, 'PROVIDER', false), scopeLimits(value)])) };
};
const samePolicy = (a, b) => stable(a) === stable(b);
const providerKey = (provider, billing) => billing === 'KIMI_CODE_SUBSCRIPTION' ? 'kimi_code' :
  billing === 'LOCAL' ? 'local' : billing === 'CLI_SUBSCRIPTION' ? 'cli-subscription' : provider;
const immutable = (record) => ({
  LedgerVersion: record.LedgerVersion, BudgetID: record.BudgetID, ProjectID: record.ProjectID,
  MissionID: record.MissionID, TaskID: record.TaskID, ExecutionID: record.ExecutionID, JobID: record.JobID,
  ...(record.GoalID === undefined ? {} : {GoalID:record.GoalID}),
  ...(record.ProfileBinding === undefined ? {} : { ProfileBinding: record.ProfileBinding }),
  LogicalRequestID: record.LogicalRequestID, RequestID: record.RequestID, AttemptID: record.AttemptID,
  IdempotencyKey: record.IdempotencyKey, Provider: record.Provider, ProviderKey: record.ProviderKey,
  BillingClass: record.BillingClass, ProfileID: record.ProfileID, RequestedModel: record.RequestedModel,
  Currency: record.Currency, TariffVersion: record.TariffVersion, PricingProvenance: record.PricingProvenance,
  EstimatedInputTokens: record.EstimatedInputTokens, ReservedOutputTokens: record.ReservedOutputTokens,
  ...(record.GovernanceVersion === undefined ? {} : {BudgetMode:record.BudgetMode, GovernanceVersion:record.GovernanceVersion, EstimatedUpperCost:record.EstimatedUpperCost}),
  ...(record.OwnerUnlimitedModel ? { OwnerUnlimitedModel:record.OwnerUnlimitedModel,
    EstimatedUpperCost:record.EstimatedUpperCost, RequestedReasoning:record.RequestedReasoning } : {}),
  ...(record.EstimateStatus ? { EstimateStatus:record.EstimateStatus } : {}),
  ReservedCost: record.ReservedCost, ResourceType: record.ResourceType, PolicyVersion: record.PolicyVersion,
  ...(record.ExecutionRole === undefined ? {} : { ExecutionRole: record.ExecutionRole, AgentID: record.AgentID,
    DeadlineAt: record.DeadlineAt, LimitsVersion: record.LimitsVersion }),
  ...(record.DeepSeekDeadlineAt === undefined ? {} : { DeepSeekDeadlineAt: record.DeepSeekDeadlineAt }),
  ...(record.GoalQuotaCommitmentAt === undefined ? {} : { GoalQuotaCommitmentAt: record.GoalQuotaCommitmentAt })
});
const goalCommitmentCurrent = (row, commitmentAt, at) =>
  row?.State === 'ACTIVE' && row.At === commitmentAt && row.Admission === 'ALLOWED' &&
  Number.isFinite(Date.parse(row.At)) && Date.parse(row.At) <= Date.parse(at) &&
  Date.parse(row.ResetAt) > Date.parse(at) &&
  (row.ShortTermStatus === 'PRO_WEEKLY_ONLY' ? row.ShortTermResetAt === null && row.EarliestResetAt === row.ResetAt :
    Date.parse(row.ShortTermResetAt) > Date.parse(at)) &&
  /^[a-f0-9]{64}$/.test(row.WindowContractSHA256 ?? '') &&
  Date.parse(row.EarliestResetAt) > Date.parse(row.ExpiresAt) &&
  Date.parse(row.ExpiresAt) > Date.parse(at);
const fingerprint = (record) => checksum(immutable(record));
const settledProviderFields = { State:'SETTLED', ReservationStatus:'SETTLED', ExecutionStatus:'SETTLED' };
const allowedSubscription = (ids, request, resource, billing) => resource === 'WORKER_RUN' &&
  request.profile?.Runtime === 'CodexCLI' && ids.includes(request.ProfileID ?? request.profile.ProfileID) &&
  ((billing === 'CLI_SUBSCRIPTION' && request.profile.Provider === 'openai' &&
    request.profile.EndpointProfile === 'codex_chatgpt' && request.profile.BillingClass === 'cli_subscription') ||
   (billing === 'EXTERNAL_MODEL_EXECUTION' && request.profile.Provider === 'profile_gateway' &&
    request.profile.EndpointProfile === 'profile_responses' && request.profile.BillingClass === 'external_model_execution'));
const transitionAllowed = (from, to) => from === to || from === 'RESERVED' &&
  ['DISPATCHING', 'SENT', 'UNKNOWN', 'FAILED', 'RELEASED'].includes(to) || from === 'DISPATCHING' &&
  ['SENT', 'UNKNOWN'].includes(to) || from === 'SENT' && ['SETTLED', 'UNKNOWN', 'FAILED'].includes(to);

const sameMoment = (left, right) => {
  const a = Date.parse(left); const b = Date.parse(right);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 2000;
};
const alive = async (owner) => {
  if (!integer(owner?.PID) || typeof owner.ProcessCreatedAt !== 'string') return false;
  if (owner.PID === process.pid) return sameMoment(processStarted, owner.ProcessCreatedAt);
  if (process.platform !== 'win32') {
    try { process.kill(owner.PID, 0); return true; } catch (error) { return error.code === 'EPERM'; }
  }
  try {
    const { stdout } = await execute('powershell', ['-NoProfile', '-Command',
      `(Get-Process -Id ${owner.PID} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
    { timeout: 5000, windowsHide: true });
    return sameMoment(stdout.trim(), owner.ProcessCreatedAt);
  } catch { return false; }
};
const superseded = async (owner, instance, seen) => {
  if (!owner) return true;
  if (owner.PID === process.pid) return owner.ProcessCreatedAt !== processStarted || owner.Instance !== instance;
  const key = `${owner.PID}:${owner.ProcessCreatedAt}`;
  if (!seen.has(key)) seen.set(key, await alive(owner));
  return !seen.get(key);
};

const LOCK_STALE_MS = 2000;
const lockOwner = async (lock) => {
  try { return { Owner: JSON.parse(await readFile(lock, 'utf8')), Corrupt: false }; }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    try { return { Owner: null, Corrupt: true, MTime: (await stat(lock)).mtimeMs }; } catch { return null; }
  }
};
const locked = async (path, operation, { reclaim = false, instance = null } = {}) => {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + 10000;
  const owner = identity(instance);
  let handle = null;
  while (!handle) {
    let created = null;
    try {
      created = await open(lock, 'wx');
      await created.writeFile(stable(owner)); await created.sync();
      handle = created;
    } catch (error) {
      if (created) { await created.close().catch(() => {}); await rm(lock, { force: true }).catch(() => {}); }
      if (error.code !== 'EEXIST') throw error;
      const current = await lockOwner(lock);
      const abandoned = current && (current.Corrupt ? Date.now() - current.MTime > LOCK_STALE_MS :
        current.Owner && reclaim && !(await alive(current.Owner)));
      if (abandoned) {
        const before = await stat(lock).catch(() => null);
        const quarantine = `${lock}.stale-${randomUUID()}`;
        try {
          await rename(lock, quarantine);
          const moved = await readFile(quarantine, 'utf8').catch(() => null);
          const after = await stat(quarantine).catch(() => null);
          const unchanged = before && after && before.size === after.size &&
            (current.Corrupt ? !moved || !moved.includes('"Instance"') : moved === stable(current.Owner));
          if (!unchanged) {
            if (!(await stat(lock).catch(() => null))) await rename(quarantine, lock).catch(() => {});
            throw fail('BUDGET_LEDGER_LOCK_CHANGED');
          }
          await rm(quarantine, { force: true });
          continue;
        } catch (moveError) {
          if (!['ENOENT', 'EPERM', 'EBUSY'].includes(moveError.code)) throw moveError;
        }
      }
      if (Date.now() >= deadline) throw fail('BUDGET_LEDGER_LOCK_UNAVAILABLE');
      await sleep(20);
    }
  }
  let result; let failure;
  try { result = await operation(); } catch (error) { failure = error; }
  let changed;
  try { changed = JSON.parse(await readFile(lock, 'utf8')).Instance !== owner.Instance; } catch { changed = true; }
  await handle.close().catch(() => {});
  if (!changed) await rm(lock, { force: true }).catch(() => {});
  if (changed) throw fail('BUDGET_LEDGER_LOCK_OWNERSHIP_CHANGED');
  if (failure) throw failure;
  return result;
};

let historicalRecovery = Object.freeze({});
let historicalRecoveryRegistered = false;

// Only the trusted host composition can provide a historical receipt verifier.
// Ordinary installations reject historical transitions instead of guessing at their grammar.
export function registerHistoricalLedgerRecovery(authority) {
  const keys = ['recoveryMarker', 'verifySupervisor', 'verifyWorker', 'verifyReview', 'isTestBudget', 'verifyTestRelease'];
  if (historicalRecoveryRegistered || !authority || keys.some(key => typeof authority[key] !== 'function')) {
    throw fail('HISTORICAL_LEDGER_RECOVERY_INVALID');
  }
  historicalRecovery = Object.freeze(Object.fromEntries(keys.map(key => [key, authority[key]])));
  historicalRecoveryRegistered = true;
}

const replayState = (path, expectedPolicy = null) => {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return replayContent(raw, expectedPolicy);
};

// Read-only Broker view. No initialization, lock creation, repair or recovery.
export function budgetReadback(raw) {
  const { policy, records, quotaCommitments } = replayContent(raw, null);
  return Object.freeze({ policy, replay: () => new Map(records),
    quotaCommitments: async () => [...quotaCommitments.values()] });
}

const replayContent = (raw, expectedPolicy) => {
  if (!raw.endsWith('\n')) throw fail('BUDGET_LEDGER_INCOMPLETE_LINE');
  const quotaCommitments = new Map();
  const records = new Map(); const attempts = new Map(); const keys = new Map();
  let policy = null; let header = false; let previousSequence = 0;
  let limitPolicy = null;
  const bindings = new Map();
  const governance = new Map();
  for (const line of raw.split('\n').filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch { throw fail('BUDGET_LEDGER_INVALID_JSON'); }
    const { Checksum, ...body } = event;
    if (Checksum !== checksum(body)) throw fail('BUDGET_LEDGER_CHECKSUM_MISMATCH');
    if (body.Kind === 'POLICY_HEADER') {
      if (header || body.Sequence !== 1 || body.LedgerVersion !== LEDGER_VERSION) throw fail('BUDGET_LEDGER_INVALID_HEADER');
      header = true; policy = body.Policy; continue;
    }
    if (!header || !policy) throw fail('BUDGET_LEDGER_HEADER_REQUIRED');
    previousSequence += 1;
    if (body.Kind === 'POLICY') {
      if (body.PolicyVersion !== policy.PolicyVersion + 1 || body.HeaderSequence !== previousSequence) {
        throw fail('BUDGET_POLICY_SEQUENCE_GAP');
      }
      policy = body.Policy; continue;
    }
    if (body.Kind === 'LIMIT_POLICY') {
      if (body.Policy.Version !== (limitPolicy?.Version ?? 0) + 1) throw fail('BUDGET_LIMITS_VERSION_GAP');
      limitPolicy = body.Policy;
      continue;
    }
    if (body.Kind === 'GOVERNANCE_DECISION') {
      const d = body.Decision;
      if (!d || d.Version !== (governance.get(d.MissionID)?.Version ?? 0)+1 || d.Authority !== 'LOCAL_AUTHENTICATED_OWNER')
        throw fail('BUDGET_GOVERNANCE_VERSION_GAP');
      id(d.MissionID, 'MISSION_ID', false);
      const { MissionID, Version, Authority, At, ...input } = d;
      const normalized = normalizeGovernance(input.Mode === 'HYBRID' ? input : { ...input, WarnAtUSD: undefined }, normalizeMissionBudgetUSD);
      if (stable({ ...normalized, MissionID, Version, Authority, At }) !== stable(d)) throw fail('BUDGET_INVALID_GOVERNANCE_DECISION');
      governance.set(MissionID, d);
      continue;
    }
    if (body.Kind === 'LIMIT_BINDING') {
      const { MissionID, Policy } = body.Binding;
      if (bindings.has(MissionID) || Policy.Version !== (limitPolicy?.Version ?? 0))
        throw fail('BUDGET_INVALID_LIMIT_BINDING');
      bindings.set(MissionID, body.Binding);
      continue;
    }
    if (body.Kind === 'SUBSCRIPTION_QUOTA') {
      const row = body.Commitment;
      const previous = quotaCommitments.get(row.MissionID);
      if (row.State === 'ACTIVE' ? previous : previous?.State !== 'ACTIVE') throw fail('BUDGET_QUOTA_SEQUENCE');
      quotaCommitments.set(row.MissionID, row);
      continue;
    }
    if (body.Kind !== 'LEDGER_EVENT' || !STATES.has(body.State) || body.Fingerprint !== fingerprint(body)) {
      throw fail('BUDGET_LEDGER_INVALID_EVENT');
    }
    const previous = records.get(body.RequestID);
    if (body.Sequence !== (previous?.Sequence ?? 0) + 1 || previous && previous.Fingerprint !== body.Fingerprint ||
      previous && !transitionAllowed(previous.State, body.State) && historicalRecovery.verifySupervisor?.(policy,previous,body) !== true) {
      throw fail('BUDGET_LEDGER_SEQUENCE_GAP');
    }
    for (const [map, key] of [[attempts, body.AttemptID], [keys, body.IdempotencyKey]]) {
      if (!key) continue;
      if (map.has(key) && map.get(key) !== body.RequestID) throw fail('BUDGET_IDENTITY_COLLISION');
      map.set(key, body.RequestID);
    }
    const review = Object.hasOwn(body,'ReviewProviderRecoveryState');
    const marker = review ? 'ReviewProviderRecoveryState' : historicalRecovery.recoveryMarker?.(body.ExecutionID);
    if (Object.keys(body).some(key => /ProviderRecoveryState$/u.test(key) && key !== marker)) {
      throw fail('PROVIDER_RECOVERY_UNVERIFIED');
    }
    const recoveryState = marker ? body[marker] : undefined;
    if (recoveryState !== undefined) {
      const settled = { ...body, ...settledProviderFields };
      if (recoveryState !== 'SETTLED' || body.State !== 'UNKNOWN' ||
          (review ? historicalRecovery.verifyReview : historicalRecovery.verifyWorker)?.(policy,previous,settled) !== true) throw fail('PROVIDER_RECOVERY_UNVERIFIED');
      records.set(body.RequestID, settled);
    } else records.set(body.RequestID, body);
  }
  if (!header || !policy) throw fail('BUDGET_LEDGER_HEADER_REQUIRED');
  if (expectedPolicy && !samePolicy(policy, expectedPolicy)) throw fail('BUDGET_POLICY_UPDATE_REQUIRED');
  return { records, attempts, keys, policy, limitPolicy, bindings, governance, quotaCommitments, headerSequence: previousSequence };
};
const writeEvent = async (path, event) => appendSynced(path, `${JSON.stringify(sealed(event))}\n`);
const localReleaseSHA = value => /^[a-f0-9]{64}$/.test(value ?? '');
const releasableLocalRun = (policy, row) => policy.ExecutionOnly === true && row?.State === 'UNKNOWN' &&
  row.ResourceType === 'WORKER_RUN' && row.Provider === (policy.ExecutionProtocols?.[row.ProfileID] === 'responses' ? 'profile_gateway' : 'openai') &&
  row.BillingClass === (policy.ExecutionProtocols?.[row.ProfileID] === 'responses' ? 'EXTERNAL_MODEL_EXECUTION' : 'CLI_SUBSCRIPTION') &&
  row.RequestID === 'worker:' + row.ExecutionID;
const localReleaseDirectory = path => path + '.local-releases';

// Each immutable entry is anchored to the original UNKNOWN Ledger row.
// The versioned Ledger remains readable and conservative under rollback.
async function localReleases(path, state) {
  const directory = localReleaseDirectory(path);
  const names = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const releases = new Map();
  for (const name of names.filter(name => name.endsWith('.json'))) {
    const { Checksum, ...proof } = JSON.parse(await readFile(join(directory, name), 'utf8'));
    const row = state.records.get('worker:' + proof.ExecutionID);
    const identity = proof.Kind === 'LOCAL_TEST_NO_SEND_RELEASE_V1'
      ? historicalRecovery.verifyTestRelease?.(state.policy, row, proof.GoalID) === true && proof.FenceSHA256 === undefined
      : proof.Kind === 'LOCAL_EXECUTION_RELEASE_V1' && releasableLocalRun(state.policy, row) &&
        proof.GoalID === row.GoalID && localReleaseSHA(proof.FenceSHA256);
    if (name !== proof.ExecutionID + '.json' || Checksum !== checksum(proof) ||
        !identity || proof.UnknownRowSHA256 !== checksum(row) || !localReleaseSHA(proof.EvidenceSHA256)) {
      throw fail('BUDGET_LOCAL_RELEASE_UNVERIFIED');
    }
    releases.set(proof.ExecutionID, proof);
  }
  return releases;
}

async function writeLocalRelease(path, proof) {
  const directory = localReleaseDirectory(path);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const temporary = join(directory, '.pending-' + randomUUID());
  await writeSynced(temporary, JSON.stringify(sealed(proof)), 'wx');
  try { await link(temporary, join(directory, proof.ExecutionID + '.json')); }
  finally { await rm(temporary, { force: true }); }
  if (process.platform !== 'win32') {
    for (const path of [directory, dirname(directory)]) {
      const handle = await open(path, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    }
  }
}
const initialize = async (path, policy) => {
  if (await replayState(path)) return;
  await writeEvent(path, { Kind: 'POLICY_HEADER', Sequence: 1, LedgerVersion: LEDGER_VERSION,
    BudgetID: policy.BudgetID, Policy: policy, At: new Date().toISOString() });
};
const charge = (record) => {
  const free = record.State === 'RELEASED' || record.State === 'FAILED';
  if (free) return { Requests: 0, WorkerRuns: 0, InputTokens: 0, OutputTokens: 0, Cost: 0 };
  if (record.ResourceType === 'WORKER_RUN') return { Requests: 0, WorkerRuns: 1, InputTokens: 0, OutputTokens: 0, Cost: 0 };
  const settled = record.State === 'SETTLED';
  return { Requests: 1, WorkerRuns: 0,
    InputTokens: settled && integer(record.ActualInputTokens) ? record.ActualInputTokens : record.EstimatedInputTokens,
    OutputTokens: settled && integer(record.ActualOutputTokens) ? record.ActualOutputTokens : record.ReservedOutputTokens,
    Cost: settled && integer(record.ActualCost) ? record.ActualCost : record.ReservedCost ?? 0 };
};
const missionSpend = (records, binding) => {
  const limit = binding?.MissionBudgetUSD;
  if (limit == null) return null;
  let spent = 0; let reserved = 0; let unknown = 0; let unbounded = false;
  for (const record of records) {
    if (record.MissionID !== binding.MissionID || record.ResourceType !== 'API_REQUEST' ||
      record.OwnerUnlimitedModel || tracksExternally(record.BudgetMode) || record.BillingClass === 'LOCAL' || ['FAILED', 'RELEASED'].includes(record.State)) continue;
    const cost = charge(record).Cost;
    if (record.State === 'SETTLED' && integer(record.ActualCost)) spent += cost;
    else if (record.State === 'UNKNOWN' || record.State === 'SETTLED') unknown += cost;
    else reserved += cost;
    unbounded ||= (record.ReservedCost === null && !(record.State === 'SETTLED' && integer(record.ActualCost))) || ['METERED_USAGE_EXCEEDS_RESERVATION', 'DEEPSEEK_USAGE_EXCEEDS_RESERVATION'].includes(record.TerminationReason);
  }
  return { LimitUSD: limit, SpentUSD: money(spent), ReservedUSD: money(reserved), UnknownUSD: money(unknown),
    RemainingUSD: unbounded ? null : money(Math.max(0, decimal(limit) - spent - reserved - unknown)) };
};
const reportedMissionSpend = (state, binding, records) => {
  if (!binding || !state.governance?.has(binding.MissionID) && !binding.BudgetControlMode) return missionSpend(records, binding);
  const budget = governanceSummary(state, binding.MissionID, decimal);
  return { LimitUSD: budget.LimitUSD, SpentUSD: budget.ConfirmedUSD, EstimatedUSD: budget.EstimatedUSD,
    ReservedUSD: budget.ReservedUSD, RemainingUSD: budget.RemainingUSD };
};
const empty = () => ({ Requests: 0, WorkerRuns: 0, InputTokens: 0, OutputTokens: 0, Cost: 0 });
const add = (total, value) => { for (const key of Object.keys(total)) total[key] += value[key]; };
const within = (used, addition, limits, prefix = 'BUDGET', enforceMoney = true) => {
  if (!limits) return;
  if (limits.maxRequests !== null && used.Requests + addition.Requests > limits.maxRequests) throw fail(`${prefix}_REQUEST_CAP`);
  if (limits.maxInputTokens !== null && used.InputTokens + addition.InputTokens > limits.maxInputTokens ||
    limits.maxOutputTokens !== null && used.OutputTokens + addition.OutputTokens > limits.maxOutputTokens) {
    throw fail(`${prefix}_TOKEN_CAP`);
  }
  if (enforceMoney && limits.maxCost !== null) {
    if (addition.Cost === null) throw fail('BUDGET_UNBOUNDED_COST');
    if (used.Cost + addition.Cost > limits.maxCost) throw fail(`${prefix}_COST_CAP`);
  }
};
const available = (used, limits) => ({ Requests: !limits || limits.maxRequests === null ? 'NOT_CONFIGURED' :
    Math.max(0, limits.maxRequests - used.Requests),
  InputTokens: !limits || limits.maxInputTokens === null ? 'NOT_CONFIGURED' : Math.max(0, limits.maxInputTokens - used.InputTokens),
  OutputTokens: !limits || limits.maxOutputTokens === null ? 'NOT_CONFIGURED' : Math.max(0, limits.maxOutputTokens - used.OutputTokens),
  Cost: !limits || limits.maxCost === null ? 'NOT_CONFIGURED' : money(Math.max(0, limits.maxCost - used.Cost)) });
const monetary = (limits) => Boolean(limits && limits.maxCost !== null);
const view = (state, expectedPolicy = null, admission = false) => {
  const { records, policy, bindings = new Map() } = state;
  const global = empty(); const actual = empty(); const reserved = empty(); const unknown = empty();
  const providers = {}; const missions = {}; const projects = {}; const currencies = {};
  const states = Object.fromEntries([...STATES].map((state) => [state, 0]));
  const boundRecords = new Map();
  const quota = {}; let unknownUsage = 0; let unknownExposure = 0; let unpriced = 0;
  for (const record of records.values()) {
    if (bindings.has(record.MissionID)) {
      if (!boundRecords.has(record.MissionID)) boundRecords.set(record.MissionID, []);
      boundRecords.get(record.MissionID).push(record);
    }
    const used = charge(record);
    if (admission && tracksExternally(record.BudgetMode)) used.Cost=0;
    add(global, used); states[record.State] += 1;
    if (ACTIVE.has(record.State)) add(reserved, used);
    if (record.State === 'SETTLED') add(actual, record.OwnerUnlimitedModel && record.CostEvidence !== 'PROVIDER' ?
      { ...used, Cost: 0 } : used);
    if (record.State === 'UNKNOWN') { add(unknown, used); unknownExposure += used.Cost; }
    for (const [map, key] of [[providers, record.ProviderKey ?? record.Provider], [missions, record.MissionID ?? 'UNATTRIBUTED'],
      [projects, record.ProjectID ?? 'UNATTRIBUTED'], [currencies, record.Currency ?? policy.Currency]]) {
      map[key] ??= empty(); add(map[key], used);
    }
    const billing = (quota[record.ProviderKey ?? record.Provider] ??= new Set());
    billing.add(record.BillingClass);
    if (!integer(record.ActualInputTokens) || !integer(record.ActualOutputTokens)) {
      if (record.ResourceType === 'API_REQUEST') unknownUsage += 1;
    }
    if (used.Requests && !tracksExternally(record.BudgetMode) && ['DIRECT_API', 'UNKNOWN', 'KIMI_CODE_SUBSCRIPTION'].includes(record.BillingClass) &&
      record.ReservedCost === null && !integer(record.ActualCost)) unpriced += 1;
  }
  const remaining = available(global, policy);
  const exhausted = policy.SubscriptionProfileIDs ? remaining.WorkerRuns === 0 :
    Object.values(remaining).some((value) => value === 0);
  const monetaryCeiling = monetary(policy) || Object.values(policy.Providers).some(monetary) ||
    Object.values(policy.Missions).some(monetary);
  const budget = exhausted ? 'EXHAUSTED' : monetaryCeiling && unpriced > 0 ? 'BLOCKED' : 'ACTIVE';
  const conditions = [];
  if (expectedPolicy && !samePolicy(policy, expectedPolicy)) conditions.push('POLICY_MISMATCH');
  if (unknownExposure > 0) conditions.push('UNKNOWN_EXPOSURE');
  if (unpriced > 0) conditions.push('UNPRICED_EXPOSURE');
  if ([...records.values()].some((record) => record.TerminationReason === 'OWNER_LOST_AMBIGUOUS')) {
    conditions.push('RECOVERY_REQUIRED');
  }
  if (!monetaryCeiling) conditions.push('NO_MONETARY_CEILING');
  const providerView = Object.fromEntries(Object.entries(providers).map(([key, value]) => {
    const billing = [...(quota[key] ?? [])];
    return [key, { ...value, BillingClass: billing.length === 1 ? billing[0] : 'MIXED',
      Available: available(value, policy.Providers[key]), QuotaStatus: billing.every((item) => SUBSCRIPTION.has(item)) ?
        'UNKNOWN' : billing.includes('UNKNOWN') ? 'UNKNOWN' : 'NOT_APPLICABLE',
      UnknownExposure: recordKeys(records, key).filter((item) => item.State === 'UNKNOWN').length }];
  }));
  return { Budget: budget, Conditions: conditions, MonetaryCeiling: monetaryCeiling,
    RecoveryRequired: conditions.includes('RECOVERY_REQUIRED'),
    LedgerVersion: LEDGER_VERSION, BudgetID: policy.BudgetID,
    PolicyVersion: policy.PolicyVersion, Currency: policy.Currency,
    PolicyMismatch: Boolean(expectedPolicy && !samePolicy(policy, expectedPolicy)),
    Requests: global.Requests, WorkerRuns: global.WorkerRuns, Cost: global.Cost,
    ...(policy.SubscriptionProfileIDs ? { RemainingWorkerRuns: policy.maxWorkerRuns === null ? null :
      Math.max(0, policy.maxWorkerRuns - global.WorkerRuns), SubscriptionCostStatus: 'UNKNOWN' } : {}),
    InputTokens: global.InputTokens, OutputTokens: global.OutputTokens, TotalTokens: global.InputTokens + global.OutputTokens,
    ActualInputTokens: actual.InputTokens, ActualOutputTokens: actual.OutputTokens, UnknownUsage: unknownUsage,
    UnknownExposure: unknownExposure, UnpricedRequests: unpriced,
    EstimatedCostUsd: policy.Currency === 'USD' ? money(global.Cost) : null, EstimatedCost: money(global.Cost),
    ReservedCostUsd: policy.Currency === 'USD' ? money(reserved.Cost) : null,
    ...(policy.DeepSeekApproval ? { ActualCost: null, CostStatus: global.Requests ? 'UNKNOWN' : 'NO_REQUESTS' } : {}),
    States: states, Global: { Reserved: reserved, ConfirmedSpent: policy.DeepSeekApproval ? { ...actual, Cost: null } : actual, Unknown: unknown, Available: remaining,
      UnknownExposure: unknownExposure },
    Providers: providerView,
    MissionBudgets: Object.fromEntries([...bindings].filter(([key, binding]) => binding.MissionBudgetUSD != null || binding.BudgetControlMode || state.governance?.has(key))
       .map(([key, binding]) => [key, reportedMissionSpend(state, binding, boundRecords.get(key) ?? [])])),
    Missions: Object.fromEntries(Object.entries(missions).map(([key, value]) => [key,
      { ...value, Available: available(value, policy.Missions[key]) }])),
    Projects: Object.fromEntries(Object.entries(projects).map(([key, value]) => [key, { ...value }])),
    Currencies: Object.fromEntries(Object.entries(currencies).map(([key, value]) => [key, { ...value, Cost: money(value.Cost) }])),
    Remaining: { requests: remaining.Requests, input_tokens: remaining.InputTokens,
      output_tokens: remaining.OutputTokens, cost_usd: remaining.Cost }, ByProvider: providers };
};
const recordKeys = (records, providerKeyValue) => [...records.values()].filter((record) =>
  (record.ProviderKey ?? record.Provider) === providerKeyValue);

export const budgetDispatch = (value) => value && typeof value === 'object' && value[DISPATCH] === true ? value : null;

export const budgetNotConfigured = () => Object.freeze({ Budget: 'NOT_CONFIGURED', LedgerVersion: LEDGER_VERSION,
  Conditions: Object.freeze(['NOT_CONFIGURED']), MonetaryCeiling: false, RecoveryRequired: false,
  BudgetID: null, Currency: null, Requests: 0, WorkerRuns: 0, InputTokens: 0, OutputTokens: 0,
  UnknownExposure: 0, Global: { Reserved: empty(), ConfirmedSpent: empty(), Available: { Requests: 'NOT_CONFIGURED',
    InputTokens: 'NOT_CONFIGURED', OutputTokens: 'NOT_CONFIGURED', Cost: 'NOT_CONFIGURED' }, UnknownExposure: 0 },
  Providers: {}, Missions: {}, Currencies: {} });

export const missionBudgetLedger = (path, limits, { fault = null, now = () => new Date().toISOString(), defaultMissionBudgetUSD = null,
  defaultBudgetControlMode = 'INTERNAL', requireQuotaCommitment = false } = {}) => {
  let policy = normalizePolicy(limits);
  const instance = instanceOf();
  const owner = () => identity(instance);
  const capabilities = new Map();
  const revoke = (requestID) => {
    for (const [token, entry] of capabilities) if (entry.RequestID === requestID) capabilities.delete(token);
  };
  const withState = async (operation, options = {}) => locked(path, async () => {
    await initialize(path, policy);
    const state = replayState(path, options.expectedPolicy === false ? null : policy);
    if (!state) throw fail('BUDGET_LEDGER_INITIALIZATION_FAILED');
    return operation(state);
  }, { ...options, instance });
  const recordLocalRelease = ({ GoalID, ExecutionID, EvidenceSHA256, FenceSHA256 }, verify, unsentTest = false) =>
    withState(async state => {
      const row = state.records.get('worker:' + ExecutionID);
      const identity = unsentTest ? historicalRecovery.verifyTestRelease?.(state.policy, row, GoalID) === true && FenceSHA256 === undefined :
        releasableLocalRun(state.policy, row) && row.GoalID === GoalID && localReleaseSHA(FenceSHA256);
      if (!identity || !localReleaseSHA(EvidenceSHA256) || typeof verify !== 'function' ||
          await verify(row) !== true) throw fail('BUDGET_LOCAL_RELEASE_UNVERIFIED');
      const existing = (await localReleases(path, state)).get(ExecutionID);
      if (existing) {
        if (existing.EvidenceSHA256 !== EvidenceSHA256 || existing.FenceSHA256 !== FenceSHA256) {
          throw fail('BUDGET_LOCAL_RELEASE_UNVERIFIED');
        }
        return existing;
      }
      const proof = { Kind: unsentTest ? 'LOCAL_TEST_NO_SEND_RELEASE_V1' : 'LOCAL_EXECUTION_RELEASE_V1', GoalID, ExecutionID,
        UnknownRowSHA256: checksum(row), EvidenceSHA256, ...(unsentTest ? {} : { FenceSHA256 }), At: now() };
      await writeLocalRelease(path, proof);
      return proof;
    }, { reclaim: true });
  const defaultsToExternal = state => {
    const limits=state?.limitPolicy?.Limits;
    return defaultBudgetControlMode==='EXTERNAL' && !policy.DeepSeekApproval && limits?.DefaultMissionBudgetUSD==null &&
      ![limits?.Mission,limits?.Supervisor,limits?.Worker,...Object.values(limits?.Workers ?? {})].some(scope=>scope?.Amount!=null);
  };
  const allowsExternalDefault=(state,missionID,amount)=>defaultsToExternal(state) && amount===undefined &&
    !state.governance?.has(missionID) && policy.Missions[missionID]?.maxCost==null &&
    ![...state.records.values()].some(record=>record.MissionID===missionID);
  const managedRoutes = () => ({ DirectAPIAllowed: policy.maxRequests > 0 && !policy.SubscriptionProfileIDs,
    SubscriptionProfileIDs: policy.SubscriptionProfileIDs ?? null });
  const reserve = (request) => withState(async (state) => {
    const AttemptID = id(request.AttemptID ?? request.RequestID ?? randomUUID(), 'ATTEMPT_ID', false);
    const IdempotencyKey = id(request.IdempotencyKey ?? AttemptID, 'IDEMPOTENCY_KEY', false);
    const prior = state.records.get(request.RequestID) ?? state.records.get(state.attempts.get(AttemptID)) ??
      state.records.get(state.keys.get(IdempotencyKey));
    const RequestID = id(request.RequestID ?? prior?.RequestID ?? randomUUID(), 'REQUEST_ID', false);
    const LogicalRequestID = id(request.LogicalRequestID ?? RequestID, 'LOGICAL_REQUEST_ID', false);
    const input = request.ReservedInputTokens ?? request.EstimatedInputTokens;
    const output = request.ReservedOutputTokens;
    if (!integer(input) || !integer(output) || output === 0 && request.ResourceType !== 'WORKER_RUN') {
      throw fail('BUDGET_UNBOUNDED_TOKENS');
    }
    if (request.ResourceType !== 'WORKER_RUN' && policy.maxOutputTokensPerRequest !== null &&
      output > policy.maxOutputTokensPerRequest) throw fail('BUDGET_REQUEST_OUTPUT_BOUND');
    const billing = normalizeBilling(request.BillingClass) ?? 'UNKNOWN';
    if (!BILLING.has(billing)) throw fail('BUDGET_INVALID_BILLING_CLASS');
    const goalQuota = request.GoalQuotaCommitmentAt;
    const bootstrap = state.quotaCommitments.get(request.MissionID)?.Bootstrap;
    if (bootstrap) {
      const runs = [...state.records.values()].filter(row => row.MissionID === request.MissionID);
      const expected = bootstrap.Profiles[runs.length];
      if (!goalQuota || billing !== 'CLI_SUBSCRIPTION' || request.ResourceType !== 'WORKER_RUN' ||
          request.ProjectID !== 'jinka' || !expected || expected !== request.ProfileID ||
          request.profile?.ReasoningEffort !== 'medium' || request.RequestedModel !==
            (expected === 'SOL_62_MEDIUM_WORKER' ? 'gpt-6.2-sol' : 'gpt-6.3-astra') ||
          runs.some(row => row.State !== 'SETTLED' || row.RuntimeModel !== row.RequestedModel)) {
        throw fail('BOOTSTRAP_CALL_SCOPE_DENIED');
      }
    }
    if (requireQuotaCommitment && billing === 'CLI_SUBSCRIPTION' &&
        state.quotaCommitments.get(request.MissionID)?.State !== 'ACTIVE') throw fail('BUDGET_QUOTA_COMMITMENT_REQUIRED');
    if (goalQuota !== undefined && (billing !== 'CLI_SUBSCRIPTION' ||
        !goalCommitmentCurrent(state.quotaCommitments.get(request.MissionID), goalQuota, now()))) {
      throw fail('BUDGET_GOAL_QUOTA_COMMITMENT_INVALID');
    }
    const resource = request.ResourceType ?? 'API_REQUEST';
    if (!RESOURCES.has(resource)) throw fail('BUDGET_INVALID_RESOURCE_TYPE');
    const binding = state.bindings.get(request.MissionID);
    const configuredRoutes=Object.hasOwn(policy.ProviderRoutes ?? {},request.MissionID) ? policy.ProviderRoutes[request.MissionID] : null;
    const declared = binding?.ProviderRoutes;
    const decision = state.governance.get(request.MissionID);
    const mode = (prior ? prior.BudgetMode : decision?.Mode ?? binding?.BudgetControlMode) ?? 'INTERNAL';
    const modelGrant = ownerUnlimitedModel(policy, request.profile);
    const unlimited = prior ? prior.OwnerUnlimitedModel : binding && modelGrant &&
      request.profile.Provider === request.Provider && request.profile.ModelID === (request.RequestedModel ?? request.ModelID) &&
      request.profile.ProfileID === request.ProfileID &&
      (billing === 'DIRECT_API' && request.profile.Runtime === 'DirectAPI' ||
       billing === 'CLI_SUBSCRIPTION' && request.profile.Runtime === 'CodexCLI') ? modelGrant : null;
    const enforceMoney = !unlimited && !tracksExternally(mode);
    if ((modelGrant || decision || Object.hasOwn(policy.ProviderRoutes ?? {},request.MissionID)) && !binding) throw fail('BUDGET_MISSION_POLICY_REQUIRED');
    if (configuredRoutes && !declared) throw fail('BUDGET_PROVIDER_ROUTE_NOT_BOUND');
    if (declared && !declared.some(r=>configuredRoutes?.some(active=>stable(active)===stable(r)) && r.Provider===(request.Provider ?? request.provider) &&
        r.ModelID===(request.RequestedModel ?? request.ModelID) && r.ProfileID===request.ProfileID &&
        (r.Route==='METERED_API_ROUTE' ? billing==='DIRECT_API' : allowedSubscription([r.ProfileID],request,resource,billing))))
      throw fail('BUDGET_PROVIDER_ROUTE_NOT_APPROVED');
    if (!unlimited && !declared && policy.SubscriptionProfileIDs && !allowedSubscription(policy.SubscriptionProfileIDs, request, resource, billing)) {
      throw fail('BUDGET_SUBSCRIPTION_ROUTE_REQUIRED');
    }
    const recordCurrency = currency(request.Currency ?? policy.Currency);
    const record = { LedgerVersion: LEDGER_VERSION, BudgetID: policy.BudgetID, ProjectID: id(request.ProjectID, 'PROJECT_ID'),
      MissionID: id(request.MissionID, 'MISSION_ID'), TaskID: id(request.TaskID, 'TASK_ID'),
      ExecutionID: id(request.ExecutionID, 'EXECUTION_ID'), JobID: id(request.JobID, 'JOB_ID'),
      ...(request.GoalID === undefined ? {} : {GoalID:id(request.GoalID,'GOAL_ID',false)}),
      ...(request.ProfileBinding === undefined ? {} : { ProfileBinding: request.ProfileBinding }),
      LogicalRequestID, RequestID, AttemptID, IdempotencyKey,
      Provider: id(request.Provider, 'PROVIDER', false), ProviderKey: id(providerKey(request.Provider, billing), 'PROVIDER_KEY', false),
      BillingClass: billing, ProfileID: id(request.ProfileID, 'PROFILE_ID'),
      RequestedModel: id(request.RequestedModel ?? request.ModelID, 'MODEL', false), RuntimeModel: null,
      Currency: recordCurrency, TariffVersion: id(request.TariffVersion, 'TARIFF_VERSION'),
      PricingProvenance: provenance(request.PricingProvenance),
      EstimatedInputTokens: input, ReservedOutputTokens: output,
      ReservedCost: units(request.ReservedCost, request.ReservedCostUsd), ActualInputTokens: null,
      ActualOutputTokens: null, ActualCost: null, ReservationStatus: 'RESERVED', ExecutionStatus: 'PENDING',
      TerminationReason: null, ResourceType: resource, Owner: owner(), PolicyVersion: policy.PolicyVersion,
      CreatedAt: now(), SentAt: null, SettledAt: null, RecoveredAt: null, Sequence: 1, State: 'RESERVED', At: now(),
      Kind: 'LEDGER_EVENT', ...(goalQuota === undefined ? {} : { GoalQuotaCommitmentAt: goalQuota }) };
    if (unlimited) {
      record.OwnerUnlimitedModel = unlimited;
      record.RequestedReasoning = request.profile?.ReasoningEffort ?? prior?.RequestedReasoning ?? null;
      record.EstimatedUpperCost = record.ReservedCost;
      record.ReservedCost = null;
    }
    const deepSeek = policy.DeepSeekApproval && resource === 'API_REQUEST';
    if (policy.DeepSeekApproval && resource === 'WORKER_RUN' &&
      (billing !== 'DIRECT_API' || record.Provider !== 'deepseek' ||
        !Object.hasOwn(policy.DeepSeekApproval.Profiles, record.ProfileID ?? '') ||
        policy.DeepSeekApproval.Profiles[record.ProfileID] !== record.RequestedModel)) throw fail('DEEPSEEK_PROFILE_MODEL_NOT_APPROVED');
    if (deepSeek) {
      if (!deepSeekRecord(record) || billing !== 'DIRECT_API' ||
        !Object.hasOwn(policy.DeepSeekApproval.Profiles, record.ProfileID ?? '') ||
        policy.DeepSeekApproval.Profiles[record.ProfileID] !== record.RequestedModel) throw fail('DEEPSEEK_PROFILE_MODEL_NOT_APPROVED');
      record.DeepSeekDeadlineAt = prior?.DeepSeekDeadlineAt ?? null;
    }
    if (prior ? prior.GovernanceVersion !== undefined : decision || declared || binding?.BudgetControlMode) {
      Object.assign(record,{BudgetMode:mode,GovernanceVersion:prior?.GovernanceVersion ?? decision?.Version ?? 0,
        EstimatedUpperCost:record.EstimatedUpperCost ?? record.ReservedCost});
      if (request.EstimateStatus && (!prior || prior.EstimateStatus)) record.EstimateStatus = request.EstimateStatus;
      if (!enforceMoney) record.ReservedCost=null;
      if (billing==='UNKNOWN') throw fail('BUDGET_UNKNOWN_ROUTE');
    }
    if (policy.SubscriptionProfileIDs && !binding) throw fail('BUDGET_MISSION_POLICY_REQUIRED');
    if (binding) {
      const routes = binding.Policy.SubscriptionProfileIDs;
      if (!unlimited && !declared && routes && !allowedSubscription(routes, request, resource, billing)) throw fail('BUDGET_SUBSCRIPTION_ROUTE_REQUIRED');
      if (!unlimited && !declared && !binding.Policy.DirectAPIAllowed && billing === 'DIRECT_API') throw fail('BUDGET_DIRECT_API_NOT_APPROVED');
      const ExecutionRole = request.ExecutionRole;
      if (!['WORKER', 'SUPERVISOR', 'COUNCIL'].includes(ExecutionRole)) throw fail('BUDGET_EXECUTION_ROLE_REQUIRED');
      const AgentID = id(request.AgentID ?? (ExecutionRole==='WORKER'?null:ExecutionRole),'AGENT_ID',false);
      Object.assign(record, { ExecutionRole, AgentID, LimitsVersion: binding.Policy.Version,
        DeadlineAt: prior?.DeadlineAt ?? null });
    }
    if (!prior && (decision || declared || binding?.BudgetControlMode || unlimited) && [...state.records.values()].some(r=>r.MissionID===record.MissionID &&
        r.LogicalRequestID===record.LogicalRequestID && ['RESERVED','DISPATCHING','SENT','UNKNOWN','SETTLED'].includes(r.State)))
      throw fail('BUDGET_LOGICAL_REQUEST_ALREADY_ACCOUNTED');
    if (prior) {
      if (record.ProfileBinding && prior.State === 'UNKNOWN') throw fail('PROFILE_EXECUTION_UNCERTAIN');
      if (prior.RequestID === RequestID && prior.Fingerprint !== fingerprint(record)) throw fail('BUDGET_REQUEST_ID_COLLISION');
      if (prior.Fingerprint === fingerprint(record) && prior.RequestID === RequestID) return prior;
      throw fail('BUDGET_IDENTITY_COLLISION');
    }
    if (policy.ProviderConcurrency && (resource === 'API_REQUEST' || BOUNDED_WORKER.has(billing))) {
      const local = policy.ExecutionOnly === true ? await localReleases(path, state) : new Map();
      const active = [...state.records.values()].filter(entry => entry.Provider === record.Provider &&
        (entry.ResourceType === 'API_REQUEST' || BOUNDED_WORKER.has(entry.BillingClass)) &&
        (ACTIVE.has(entry.State) || entry.State === 'UNKNOWN' && !local.has(entry.ExecutionID)));
      for (const key of [record.Provider, record.Provider + '/' + record.RequestedModel]) {
        if (!Object.hasOwn(policy.ProviderConcurrency,key)) continue;
        const count = key === record.Provider ? active.length : active.filter(entry => entry.RequestedModel === record.RequestedModel).length;
        if (count >= policy.ProviderConcurrency[key]) throw fail('PROVIDER_CONCURRENCY_LIMIT');
      }
    }
    if (recordCurrency !== policy.Currency && [policy, policy.Providers[record.ProviderKey], policy.Missions[record.MissionID]]
      .some(monetary)) throw fail('BUDGET_CURRENCY_MISMATCH');
    const chargeable = [...state.records.values()].filter(item => !item.OwnerUnlimitedModel);
    const used = view({...state,records:new Map(chargeable.map(item => [item.RequestID,item]))},null,true);
    const addition = charge(record);
    const ledgerMonetary = monetary(policy) || Object.values(policy.Providers).some(monetary) ||
      Object.values(policy.Missions).some(monetary);
    const configuredLimit = decision?.LimitUSD ?? binding?.MissionBudgetUSD ?? money(policy.Missions[record.MissionID]?.maxCost) ?? money(policy.maxCost);
    if ((decision || declared || (binding && configuredLimit==null)) && enforceMoney && billing==='DIRECT_API' && resource==='API_REQUEST' &&
        (configuredLimit===null || record.ReservedCost===null)) throw fail('BUDGET_INTERNAL_PRICED_LIMIT_REQUIRED');
    if (enforceMoney && resource === 'API_REQUEST' && ledgerMonetary && used.UnpricedRequests > 0) {
      throw fail('BUDGET_UNPRICED_EXPOSURE');
    }
    if (resource === 'API_REQUEST' && ['DIRECT_API', 'UNKNOWN'].includes(billing) && record.ReservedCost === null &&
      enforceMoney && ledgerMonetary) throw fail('BUDGET_UNBOUNDED_COST');
    if (record.ProfileBinding !== undefined || policy.ExecutionProtocols) {
      const binding = record.ProfileBinding;
      if (!policy.ExecutionProtocols || !binding || Object.keys(binding).length !== 7 || !Number.isSafeInteger(binding.ProfileRevision) ||
          binding.ProfileRevision < 1 || ![binding.ProfileDigest, binding.PolicyDigest, binding.ExecutionGrantID]
            .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
          binding.CLIAdapter !== 'CodexCLI' || !/^\d+\.\d+\.\d+$/.test(binding.CLIVersion) ||
          !['SUPERVISOR','WORKER','REVIEWER','TEST_ENGINEER'].includes(binding.Role))
        throw fail('PROFILE_EXECUTION_BINDING_INVALID');
    }
    if (policy.ExecutionOnly === true) {
      const expectedBilling = policy.ExecutionProtocols?.[record.ProfileID] === 'responses' ? 'EXTERNAL_MODEL_EXECUTION' : 'CLI_SUBSCRIPTION';
      if (resource !== 'WORKER_RUN' || billing !== expectedBilling ||
          record.Provider !== (expectedBilling === 'CLI_SUBSCRIPTION' ? 'openai' : 'profile_gateway') ||
          !record.GoalID || goalQuota !== undefined || !policy.SubscriptionProfileIDs.includes(record.ProfileID))
        throw fail('EXECUTION_LEDGER_SCOPE_DENIED');
    } else if (!unlimited && resource === 'WORKER_RUN') {
      if (policy.maxWorkerRuns === null) throw fail('BUDGET_WORKER_LIMIT_REQUIRED');
      const extra = billing==='CLI_SUBSCRIPTION' && policy.AdditionalSubscriptionRunMissionID===record.MissionID ? 1 : 0;
      const released = historicalRecovery.isTestBudget?.(policy) ? (await localReleases(path, state)).size : 0;
      if (used.WorkerRuns - released + 1 > policy.maxWorkerRuns + extra) throw fail('BUDGET_WORKER_RUN_CAP');
    } else if (!unlimited) {
      within(used, addition, policy, 'BUDGET', enforceMoney);
      within(used.Providers[record.ProviderKey] ?? empty(), addition, policy.Providers[record.ProviderKey], 'BUDGET_PROVIDER',enforceMoney);
      within(used.Missions[record.MissionID ?? 'UNATTRIBUTED'] ?? empty(), addition,
        policy.Missions[record.MissionID], 'BUDGET_MISSION',enforceMoney);
    }
    if (binding) {
      if (recordCurrency !== binding.Policy.Currency) throw fail('BUDGET_CURRENCY_MISMATCH');
      const missionLimit = decision?.LimitUSD ?? binding.MissionBudgetUSD;
      if (enforceMoney && missionLimit != null && resource === 'API_REQUEST' && billing !== 'LOCAL') {
        const remaining = missionSpend(state.records.values(), {...binding,MissionBudgetUSD:missionLimit}).RemainingUSD;
        if (recordCurrency !== 'USD' || record.ReservedCost === null || remaining === null)
          throw fail('BUDGET_MISSION_COST_UNKNOWN');
        if (record.ReservedCost > decimal(remaining)) throw fail('BUDGET_MISSION_AMOUNT_CAP');
      }
      record.DeadlineAt = missionLimitAdmission(binding, chargeable, record, Date.parse(record.CreatedAt),enforceMoney);
    }
    if (deepSeek) {
      const settings = state.limitPolicy?.Limits.DeepSeek;
      const records = [...state.records.values()].filter(deepSeekRecord);
      if (records.some((item) => item.TerminationReason === 'DEEPSEEK_USAGE_EXCEEDS_RESERVATION'))
        throw fail('DEEPSEEK_USAGE_RECONCILIATION_REQUIRED');
      if (!unlimited && settings?.Amount !== undefined) {
        if (enforceMoney && (record.ReservedCost === null || used.UnpricedRequests > 0)) throw fail('BUDGET_UNBOUNDED_COST');
        within(used, addition, { maxRequests: settings.Requests, maxInputTokens: settings.InputTokens,
          maxOutputTokens: settings.OutputTokens, maxCost: decimal(settings.Amount) }, 'DEEPSEEK_F4',enforceMoney);
      }
      record.DeepSeekDeadlineAt = deepSeekAdmission(policy.DeepSeekApproval, settings, records,
        Date.parse(record.CreatedAt), used.Requests);
    }
    const event = { ...record, Fingerprint: fingerprint(record) };
    await fault?.('BEFORE_RESERVE_APPEND', event);
    await writeEvent(path, event);
    await fault?.('AFTER_RESERVE_APPEND', event);
    Object.defineProperty(event, 'Capability', { value: capability(record), enumerable: false });
    return event;
  });
  const transition = (RequestID, next, fields = {}) => withState(async (state) => {
    let current = state.records.get(RequestID);
    if (!current) throw fail('BUDGET_UNKNOWN_REQUEST');
    if (!STATES.has(next) || next === 'RESERVED') throw fail('BUDGET_INVALID_TRANSITION');
    const allowed = transitionAllowed(current.State, next);
    if (!allowed || TERMINAL.has(current.State) && current.State !== next) throw fail('BUDGET_INVALID_TRANSITION');
    if (current.GoalQuotaCommitmentAt !== undefined && ['DISPATCHING', 'SENT'].includes(next) &&
        !goalCommitmentCurrent(state.quotaCommitments.get(current.MissionID), current.GoalQuotaCommitmentAt, now())) {
      throw fail('BUDGET_GOAL_QUOTA_COMMITMENT_INVALID');
    }
    if (current.State === next) {
      for (const key of ['ActualInputTokens', 'ActualOutputTokens', 'ActualReasoningTokens', 'ActualCost']) {
        if (fields[key] !== undefined && units(fields[key], null) !== current[key]) throw fail('BUDGET_CONFLICTING_TRANSITION');
      }
      return current;
    }
    if (current.State === 'RESERVED' && next === 'SENT') {
      const dispatching = { ...current, State: 'DISPATCHING', ReservationStatus: 'DISPATCHING',
        ExecutionStatus: 'DISPATCHING', Sequence: current.Sequence + 1, At: now() };
      await fault?.('BEFORE_TRANSITION_APPEND', dispatching);
      await writeEvent(path, dispatching); current = dispatching;
    }
    const at = now();
    const actualCost = fields.ActualCost !== undefined ? units(fields.ActualCost, null) :
      fields.ActualCostUsd !== undefined ? units(fields.ActualCostUsd, null) : current.ActualCost;
    const event = { ...current, State: next, ReservationStatus: next, ExecutionStatus: next,
      TerminationReason: ['UNKNOWN', 'FAILED', 'RELEASED'].includes(next) ? category(fields.TerminationReason ?? fields.FailureReason) : current.TerminationReason,
      ActualInputTokens: fields.ActualInputTokens ?? current.ActualInputTokens,
      ActualOutputTokens: fields.ActualOutputTokens ?? current.ActualOutputTokens,
      ...(integer(fields.ActualReasoningTokens) ? { ActualReasoningTokens:fields.ActualReasoningTokens } : {}),
      ...(fields.CostEvidence === 'PROVIDER' && actualCost !== null ? {CostEvidence:'PROVIDER'} : {}),
      ActualCost: actualCost,
      RuntimeModel: id(fields.RuntimeModel, 'RUNTIME_MODEL') ?? current.RuntimeModel,
      SentAt: next === 'SENT' ? at : current.SentAt, SettledAt: next === 'SETTLED' ? at : current.SettledAt,
      RecoveredAt: fields.RecoveredAt ? at : current.RecoveredAt, Sequence: current.Sequence + 1, At: at };
    if (next === 'SETTLED') {
      for (const key of ['ActualInputTokens', 'ActualOutputTokens']) if (event[key] !== null && !integer(event[key])) throw fail('BUDGET_INVALID_USAGE');
    }
    await fault?.('BEFORE_TRANSITION_APPEND', event);
    await writeEvent(path, event);
    if (TERMINAL.has(next)) revoke(RequestID);
    await fault?.('AFTER_TRANSITION_APPEND', event);
    return event;
  });
  const recoverProvider = (executionID, evidenceSHA256, verify, valid, outcome) => withState(async state => {
    const current = state.records.get('worker:' + executionID);
    if (typeof verify !== 'function' || await verify(current,evidenceSHA256) !== true) {
      throw fail('PROVIDER_RECOVERY_UNVERIFIED');
    }
    if (current?.State === 'SETTLED' && current.ProviderRecoverySHA256 === evidenceSHA256 &&
        valid?.(state.policy,{ ...current, State:'UNKNOWN' },current)) return current;
    const at = now();
    const event = { ...current, ...outcome, ...settledProviderFields,
      RuntimeModel:current?.RequestedModel, ProviderRecoverySHA256:evidenceSHA256, RecoveredAt:at,
      SettledAt:at, Sequence:(current?.Sequence ?? 0)+1, At:at };
    if (valid?.(state.policy,current,event) !== true) throw fail('PROVIDER_RECOVERY_UNVERIFIED');
    // Older rollback builds can replay the transport uncertainty and still fail closed.
    const recoveryMarker = outcome.ApplicationOutcome === 'REVIEW_ACCEPTED' ? 'ReviewProviderRecoveryState' : historicalRecovery.recoveryMarker?.(executionID);
    const persisted = recoveryMarker ? { ...event, State:'UNKNOWN',
      ReservationStatus:'UNKNOWN', ExecutionStatus:'UNKNOWN', [recoveryMarker]:'SETTLED' } : event;
    await writeEvent(path,persisted);
    return event;
  });
  const status = async () => {
    const state = replayState(path, null);
    return { ...view(state ?? { records: new Map(), policy }, policy), DefaultBudgetControlMode:defaultsToExternal(state)?'EXTERNAL':'INTERNAL',
      Governance: Object.fromEntries([...new Set([...(state?.bindings.keys() ?? []),...(state?.governance.keys() ?? [])])].map(id=>
        [id,governanceSummary(state,id,decimal)])),
      ProviderRoutePolicy:{SubscriptionProfileIDs:policy.SubscriptionProfileIDs ?? null, ProviderRoutes:policy.ProviderRoutes ?? {},
        ProviderConcurrency:policy.ProviderConcurrency ?? {}},
      ...(defaultMissionBudgetUSD === null ? {} : { DefaultMissionBudgetUSD: state?.limitPolicy?.Limits.DefaultMissionBudgetUSD ??
        state?.limitPolicy?.Limits.Mission.Amount ?? defaultMissionBudgetUSD }) };
  };
  const capability = (record) => {
    const token = randomUUID();
    capabilities.set(token, { Token: token, RequestID: record.RequestID, Provider: record.Provider,
      ProviderKey: record.ProviderKey, RequestedModel: record.RequestedModel, MissionID: record.MissionID,
      ExecutionID: record.ExecutionID, AttemptID: record.AttemptID, BudgetID: record.BudgetID,
      PolicyVersion: record.PolicyVersion, DeadlineAt: earliestDeadline(record), BillingClass: record.BillingClass, ResourceType: record.ResourceType,
      Consumed: false });
    return Object.freeze({ [CAPABILITY]: token });
  };
  const verify = (value, context = {}) => {
    const token = value?.[CAPABILITY];
    if (typeof token !== 'string') throw fail('BUDGET_CAPABILITY_FORGED');
    const entry = capabilities.get(token);
    if (!entry) throw fail('BUDGET_CAPABILITY_UNKNOWN');
    if (entry.Consumed) throw fail('BUDGET_CAPABILITY_REUSED');
    if (entry.DeadlineAt && Date.parse(now()) >= Date.parse(entry.DeadlineAt)) throw fail('BUDGET_TIME_CAP');
    if (entry.BudgetID !== policy.BudgetID || entry.PolicyVersion !== policy.PolicyVersion) {
      throw fail('BUDGET_CAPABILITY_POLICY_MISMATCH');
    }
    if (context.Provider !== undefined && context.Provider !== entry.Provider) throw fail('BUDGET_CAPABILITY_PROVIDER_MISMATCH');
    if (context.ProviderKey !== undefined && context.ProviderKey !== entry.ProviderKey) throw fail('BUDGET_CAPABILITY_PROVIDER_MISMATCH');
    if (context.Model !== undefined && context.Model !== entry.RequestedModel) throw fail('BUDGET_CAPABILITY_MODEL_MISMATCH');
    if (context.MissionID !== undefined && context.MissionID !== entry.MissionID) throw fail('BUDGET_CAPABILITY_MISSION_MISMATCH');
    if (context.ExecutionID !== undefined && context.ExecutionID !== entry.ExecutionID) throw fail('BUDGET_CAPABILITY_EXECUTION_MISMATCH');
    if (context.AttemptID !== undefined && context.AttemptID !== entry.AttemptID) throw fail('BUDGET_CAPABILITY_ATTEMPT_MISMATCH');
    if (context.RequestID !== undefined && context.RequestID !== entry.RequestID) throw fail('BUDGET_CAPABILITY_REQUEST_MISMATCH');
    if (context.BillingClass !== undefined && normalizeBilling(context.BillingClass) !== entry.BillingClass) {
      throw fail('BUDGET_CAPABILITY_BILLING_MISMATCH');
    }
    return entry;
  };
  const consume = (value, context = {}) => {
    const entry = verify(value, context);
    if (entry.ResourceType !== 'API_REQUEST' && entry.ResourceType !== 'WORKER_RUN') throw fail('BUDGET_CAPABILITY_SCOPE');
    entry.Consumed = true;
    return Object.freeze({ ReservationID: entry.RequestID, RequestID: entry.RequestID, Provider: entry.Provider,
      ProviderKey: entry.ProviderKey, RequestedModel: entry.RequestedModel, MissionID: entry.MissionID,
      ExecutionID: entry.ExecutionID, AttemptID: entry.AttemptID, BillingClass: entry.BillingClass });
  };
  const dispatch = Object.freeze({ [DISPATCH]: true, Managed: true,
    info: () => Object.freeze({ SecurityDomain: 'MANAGED', BudgetID: policy.BudgetID, PolicyVersion: policy.PolicyVersion,
      ...(policy.DeepSeekApproval ? { DeepSeekOnly: true } : {}) }),
    authorize: (reservation, context = {}) => {
      if (!reservation || typeof reservation !== 'object' || Array.isArray(reservation) || !reservation.Capability) {
        throw fail('BUDGET_CAPABILITY_REQUIRED');
      }
      return consume(reservation.Capability, { ...context, RequestID: reservation.RequestID,
        MissionID: reservation.MissionID, ExecutionID: reservation.ExecutionID,
        AttemptID: reservation.AttemptID, BillingClass: reservation.BillingClass });
    } });
  const admission = Object.freeze({ verify, consume });
  return Object.freeze({ path: () => path,
    ensureInitialized: () => withState(state => state.policy),
    policy: () => policy,
    routePreflight: async (missionID,profiles,requiredRuns,{newMission=false}={}) => {
      id(missionID,'MISSION_ID');
      bounded(requiredRuns,'WORKER_RUNS');
      const state = replayState(path,policy) ?? {records:new Map(), policy};
      const binding = state.bindings?.get(missionID);
      const configuredRoutes=Object.hasOwn(policy.ProviderRoutes ?? {},missionID) ? policy.ProviderRoutes[missionID] : null;
      const routes=binding?.ProviderRoutes ? binding.ProviderRoutes.filter(r=>configuredRoutes?.some(active=>stable(active)===stable(r))) :
        binding && configuredRoutes ? [] : configuredRoutes;
      const chargeable = new Map([...state.records].filter(([,entry]) => !entry.OwnerUnlimitedModel));
      const snapshot = view({...state,records:chargeable},policy,true);
      const recoveryRequired = [...state.records.values()].some(record =>
        record.TerminationReason === 'OWNER_LOST_AMBIGUOUS');
      const forecast=newMission && !binding && allowsExternalDefault(state,missionID) ?
        {...state,bindings:new Map([[missionID,{BudgetControlMode:'EXTERNAL'}]])} : state;
      const governance = governanceSummary(forecast,missionID,decimal);
      const profileAllowed = p => {
        if (!p) return false;
        const declared = routes?.find(r=>r.Provider===p.Provider && r.ModelID===p.ModelID && r.ProfileID===p.ProfileID);
        if (routes && !declared) return false;
        if (ownerUnlimitedModel(policy,p)) return true;
        if (p.Runtime==='CodexCLI') return declared?.Route!=='METERED_API_ROUTE' &&
          allowedSubscription(declared?[declared.ProfileID]:policy.SubscriptionProfileIDs ?? [],
            {profile:p},'WORKER_RUN','CLI_SUBSCRIPTION');
        const directAllowed = routes ? declared?.Route === 'METERED_API_ROUTE' :
          !policy.SubscriptionProfileIDs && (binding?.Policy.DirectAPIAllowed ?? true);
        return p.Runtime==='DirectAPI' && directAllowed && policy.maxRequests>0 &&
          (!governance.InternalMonetaryEnforcement || (governance.LimitUSD ?? money(policy.maxCost))!=null &&
          tariffRates(p.Provider,p.ModelID,policy)!=null);
      };
      const extra = policy.AdditionalSubscriptionRunMissionID===missionID && profiles.every(p=>p?.Runtime==='CodexCLI') ? 1 : 0;
      const remaining = policy.maxWorkerRuns == null ? null : Math.max(0,policy.maxWorkerRuns+extra-snapshot.WorkerRuns);
      const cappedDirect = profiles.some(p => p?.Runtime === 'DirectAPI' && !ownerUnlimitedModel(policy,p));
      const cappedRuns = profiles.some(p => p?.Runtime !== 'DirectAPI' && !ownerUnlimitedModel(policy,p)) ? requiredRuns : 0;
      return {MissionID:missionID, Allowed:profiles.length>0 && profiles.every(profileAllowed) &&
        (!cappedRuns || remaining!==null && remaining>=cappedRuns) &&
        !snapshot.PolicyMismatch && !recoveryRequired &&
        (!cappedDirect || !governance.InternalMonetaryEnforcement || (snapshot.Budget==='ACTIVE' && !snapshot.UnknownExposure)) &&
        (!cappedDirect || ['Requests','InputTokens','OutputTokens'].every(k=>snapshot.Global.Available[k]!==0)),
        OwnerUnlimitedModels:profiles.map(p => ownerUnlimitedModel(policy,p)).filter(Boolean),
        RemainingWorkerRuns:remaining,
        RemainingRequests:Math.max(0,policy.maxRequests-snapshot.Requests),
        MaxRequests:policy.maxRequests, LimitUSD:governance.InternalMonetaryEnforcement?(governance.LimitUSD ?? money(policy.maxCost)):null,
        BudgetPolicy:governance};
    },
    usage: (missionID) => {
      id(missionID,'MISSION_ID',false);
      const state = replayState(path,policy) ?? {records:new Map(), policy};
      return {MissionID:missionID, BudgetPolicy:governanceSummary(state,missionID,decimal),
        Calls:[...state.records.values()].filter(r=>r.MissionID===missionID).map(usageEntry)};
    },
    configureGovernance: (missionID,input,expectedVersion,authority) => withState(async state=>{
      if(authority!=='LOCAL_AUTHENTICATED_OWNER') throw fail('BUDGET_GOVERNANCE_OWNER_REQUIRED');
      id(missionID,'MISSION_ID',false);
      const current=state.governance.get(missionID);
      if(expectedVersion!==(current?.Version ?? 0)) throw fail('BUDGET_GOVERNANCE_VERSION_CONFLICT');
      if([...state.records.values()].some(r=>r.MissionID===missionID && (ACTIVE.has(r.State) || r.State==='UNKNOWN')))
        throw fail('BUDGET_GOVERNANCE_OUTSTANDING_USAGE');
      const decision={...normalizeGovernance(input,normalizeMissionBudgetUSD), MissionID:missionID,
        Version:expectedVersion+1, Authority:authority, At:now()};
      await writeEvent(path,{Kind:'GOVERNANCE_DECISION',Decision:decision});
      return decision;
    }),
    recoverFirstSupervisor: (executionID, evidenceSHA256, verify) => recoverProvider(executionID, evidenceSHA256,
      verify, historicalRecovery.verifySupervisor, {}),
    recoverFirstSol: (executionID, evidenceSHA256, verify) => recoverProvider(executionID, evidenceSHA256,
      verify, historicalRecovery.verifyWorker, { ProviderTurn:'COMPLETED', ApplicationOutcome:'NO_PROGRESS', WorkerDiff:'EMPTY' }),
    recoverFirstExternalReview: (executionID, evidenceSHA256, verify) => recoverProvider(executionID, evidenceSHA256,
      verify, historicalRecovery.verifyReview, { ProviderTurn:'COMPLETED', ApplicationOutcome:'REVIEW_ACCEPTED' }),
    quotaCommitments: () => withState(state => [...state.quotaCommitments.values()]),
    readQuotaCommitments: () => {
      const state = replayState(path, policy);
      return state ? [...state.quotaCommitments.values()] : null;
    },
    reconcileExpiredUnusedQuota: ({ ObservedAt, ResetAt, WindowContractSHA256 }) => withState(async state => {
      if (!requireQuotaCommitment) return null;
      const observed = Date.parse(ObservedAt);
      const reset = Date.parse(ResetAt);
      const at = now();
      const current = Date.parse(at);
      if (![observed, reset, current].every(Number.isFinite) || observed > current ||
          current - observed > QUOTA_MAX_AGE_MS || reset <= current ||
          !/^[a-f0-9]{64}$/.test(WindowContractSHA256 ?? '')) throw fail('BUDGET_QUOTA_RECONCILIATION_REQUIRED');
      const [old] = [...state.quotaCommitments.values()].filter(row => row.State === 'ACTIVE');
      const oldReset = Date.parse(old?.ResetAt);
      const expires = Date.parse(old?.ExpiresAt);
      if (!old || ![oldReset, expires].every(Number.isFinite) || expires > oldReset || oldReset > observed ||
          oldReset >= reset || old.WindowContractSHA256 === WindowContractSHA256 ||
          [...state.records.values()].some(entry => entry.MissionID === old.MissionID)) return null;
      const commitment = { ...old, State: 'RECONCILED', FinishedAt: at, Outcome: {
        Reconciliation: 'EXPIRED_BEFORE_RESERVATION', ActualObservedCost: null, Complete: false,
        ObservedAt, ResetAt, WindowContractSHA256
      } };
      await writeEvent(path, { Kind: 'SUBSCRIPTION_QUOTA', Commitment: commitment });
      return commitment;
    }),
    commitQuota: (missionID, evaluate) => withState(async state => {
      if (!requireQuotaCommitment || state.policy.maxRequests !== 0 || !state.policy.SubscriptionProfileIDs) {
        throw fail('BUDGET_QUOTA_NOT_CONFIGURED');
      }
      id(missionID, 'MISSION_ID', false);
      const rows = [...state.quotaCommitments.values()];
      if (state.quotaCommitments.has(missionID)) throw fail('BUDGET_QUOTA_MISSION_ALREADY_RECORDED');
      if (rows.some(row => row.State === 'ACTIVE')) throw fail('BUDGET_QUOTA_OUTSTANDING_COMMITMENT');
      const result = evaluate(rows);
      if (result.Admission !== 'ALLOWED') throw fail(result.HoldReason ?? 'BUDGET_QUOTA_FORECAST_HOLD');
      const commitment = { ...result, MissionID: missionID, State: 'ACTIVE', At: now() };
      await writeEvent(path, { Kind: 'SUBSCRIPTION_QUOTA', Commitment: commitment });
      return commitment;
    }),
    finishQuota: (missionID, outcome) => withState(async state => {
      const row = state.quotaCommitments.get(missionID);
      if (!requireQuotaCommitment || row?.State !== 'ACTIVE' || [...state.records.values()].some(entry =>
        entry.MissionID === missionID && (ACTIVE.has(entry.State) || entry.State === 'UNKNOWN'))) {
        throw fail('BUDGET_QUOTA_RECONCILIATION_REQUIRED');
      }
      const commitment = { ...row, Outcome: outcome, State: 'RECONCILED', FinishedAt: now() };
      await writeEvent(path, { Kind: 'SUBSCRIPTION_QUOTA', Commitment: commitment });
      return commitment;
    }),
    reserve, transition, status, admission, dispatch,
    releaseLocalSlot: (scope, verify) => recordLocalRelease(scope, verify),
    releaseUnsentLocalTest: (scope, verify) => recordLocalRelease(scope, verify, true),
    async localTestRuns() {
      if (!historicalRecovery.isTestBudget?.(policy)) return null;
      const state = replayState(path, policy);
      if (!state) return [];
      const releases = await localReleases(path, state);
      return [...state.records.values()].filter(row => !releases.has(row.ExecutionID));
    },
    replay: () => replayState(path, null)?.records ?? new Map(),
    async readLocalRelease(executionID) {
      const state = replayState(path, policy);
      if (!state || !releasableLocalRun(state.policy, state.records.get('worker:' + executionID))) return null;
      return (await localReleases(path, state)).get(executionID) ?? null;
    },
    limits: (missionID = null) => withState((state) => {
      const binding = state.bindings.get(missionID);
      const expires = missionDeadline(binding);
      const records = policy.DeepSeekApproval ? [...state.records.values()].filter(deepSeekRecord) : [];
      const direct = state.limitPolicy?.Limits.DeepSeek;
      const status = view(state);
      const spent = status.Requests;
      const elapsed = records.length > 0 && direct ? Math.max(0, Math.ceil((deepSeekWindow(policy.DeepSeekApproval,
        direct, records, Date.parse(now())) - Date.parse(now())) / 1000)) : null;
      const DeepSeek = policy.DeepSeekApproval ? { BudgetID: policy.BudgetID, RequestsRemaining: Math.max(0, Math.min(policy.maxRequests,
        direct?.Requests ?? Infinity) - spent), RemainingSeconds: elapsed,
      MaxDurationSeconds: policy.DeepSeekApproval.MaxDurationSeconds,
      MaxRequestTimeoutSeconds: policy.DeepSeekApproval.MaxRequestTimeoutSeconds,
      CostStatus: records.length ? 'UNKNOWN' : 'NO_REQUESTS',
      AuthorizedMonetaryCeiling: money(policy.maxCost), AllowTimeOnly: policy.DeepSeekApproval.AllowTimeOnly && policy.maxCost === null } : null;
      return { Configured: true, DeepSeek, Currency: policy.Currency, DefaultBudgetControlMode:defaultsToExternal(state)?'EXTERNAL':'INTERNAL', ...managedRoutes(),
        ...(binding?.ProviderRoutes ? { DirectAPIAllowed:policy.maxRequests > 0 && binding.ProviderRoutes.some(r =>
          r.Route === 'METERED_API_ROUTE' && policy.ProviderRoutes?.[missionID]?.some(active=>stable(active)===stable(r))) } : {}),
        BudgetPolicy: missionID ? governanceSummary(state,missionID,decimal) : null,
        GlobalExecutionLimit: policy.maxWorkerRuns,
        GlobalExecutionsUsed: [...state.records.values()].reduce((total, record) => total + charge(record).WorkerRuns, 0),
        UnknownExposures: [...state.records.values()].filter((record) => record.State === 'UNKNOWN').length,
        Defaults: state.limitPolicy, Binding: binding ?? null,
        ...(defaultMissionBudgetUSD === null ? {} : { DefaultMissionBudgetUSD: state.limitPolicy?.Limits.DefaultMissionBudgetUSD ??
          state.limitPolicy?.Limits.Mission.Amount ?? defaultMissionBudgetUSD }),
        MissionBudget: reportedMissionSpend(state, binding, state.records.values()), GlobalBudget: status.Budget,
        ProviderBudgets: status.Providers,
        RemainingSeconds: Number.isFinite(expires) ? Math.max(0, Math.ceil((expires - Date.parse(now())) / 1000)) : null,
        Usage: missionID ? missionLimitsUsage(state.records.values(), missionID) : null };
    }),
    updateLimits: (limits, expectedVersion, approval) => withState(async (state) => {
      if (!['LOCAL_AUTHENTICATED_OWNER', 'OWNER_CAMPAIGN_APPROVAL'].includes(approval))
        throw fail('BUDGET_LIMITS_APPROVAL_REQUIRED');
      if (expectedVersion !== (state.limitPolicy?.Version ?? 0)) throw fail('BUDGET_LIMITS_VERSION_CONFLICT');
        const normalized = normalizeMissionLimits(limits);
      const direct = normalized.DeepSeek;
      const oldDirect = state.limitPolicy?.Limits.DeepSeek;
      if (policy.DeepSeekApproval || direct) {
        if (!policy.DeepSeekApproval || !direct) throw fail('DEEPSEEK_F4_POLICY_REQUIRED');
        const mandatoryAmount = monetary(policy) || Object.values(policy.Providers).some(monetary) ||
          Object.values(policy.Missions).some(monetary);
        if (direct.Mode === 'TIME_LIMITED' && (!policy.DeepSeekApproval.AllowTimeOnly || mandatoryAmount))
          throw fail('DEEPSEEK_TIME_ONLY_NOT_AUTHORIZED');
        if (direct.Mode === 'UNLIMITED_USER_LIMITS' && policy.maxCost === null)
          throw fail('DEEPSEEK_MONETARY_LIMIT_REQUIRED');
        if (stable(direct) !== stable(oldDirect ?? null) &&
          [...state.records.values()].some((record) => deepSeekRecord(record) && ACTIVE.has(record.State)))
          throw fail('DEEPSEEK_ACTIVE_REQUESTS');
      }
      const updated = { PolicyID: state.limitPolicy?.PolicyID ?? randomUUID(), Version: expectedVersion + 1,
        Scope: 'FUTURE_MISSIONS', Approval: approval, EffectiveAt: now(), Currency: policy.Currency,
        ...managedRoutes(), Limits: normalized };
      await writeEvent(path, { Kind: 'LIMIT_POLICY', Policy: updated });
      return updated;
    }),
    bindLimits: (missionID, explicitBudget, {newMission=false}={}) => withState(async (state) => {
      const MissionID = id(missionID, 'MISSION_ID', false);
      if (state.bindings.has(MissionID)) return state.bindings.get(MissionID);
      const externalDefault=newMission && allowsExternalDefault(state,MissionID,explicitBudget);
      if (!externalDefault && !state.governance.has(MissionID) && !Object.hasOwn(policy.ProviderRoutes ?? {},MissionID) && !state.limitPolicy && defaultMissionBudgetUSD === null && explicitBudget === undefined) return null;
      const explicit = explicitBudget === undefined ? null : normalizeMissionBudgetUSD(explicitBudget);
      const chosen = explicit ?? money(policy.Missions[MissionID]?.maxCost) ?? state.limitPolicy?.Limits.DefaultMissionBudgetUSD ??
        state.limitPolicy?.Limits.Mission.Amount ?? defaultMissionBudgetUSD;
      const Profile = state.limitPolicy ?? { Version: 0, Currency: policy.Currency, ...managedRoutes(), Limits: normalizeMissionLimits() };
      const binding = { MissionID, StartedAt: now(), Policy: Profile,
        ...(Object.hasOwn(policy.ProviderRoutes ?? {},MissionID) ? {ProviderRoutes:policy.ProviderRoutes[MissionID]} : {}),
        ...(externalDefault ? {BudgetControlMode:'EXTERNAL'} : {}),
        ...(chosen == null || externalDefault || tracksExternally(state.governance.get(MissionID)?.Mode) ?
          {} : { MissionBudgetUSD: normalizeMissionBudgetUSD(chosen) }) };
      await writeEvent(path, { Kind: 'LIMIT_BINDING', Binding: binding });
      return binding;
    }),
    updatePolicy: async (next, authorization) => {
      if (authorization !== 'OWNER_APPROVED') throw fail('BUDGET_POLICY_UNAUTHORIZED');
      return withState(async (state) => {
        const updated = normalizePolicy({ ...next, BudgetID: policy.BudgetID, PolicyVersion: state.policy.PolicyVersion + 1 });
        if (updated.PolicyVersion !== state.policy.PolicyVersion + 1) throw fail('BUDGET_POLICY_SEQUENCE_GAP');
        await writeEvent(path, { Kind: 'POLICY', PolicyVersion: updated.PolicyVersion, HeaderSequence: state.headerSequence + 1,
          Policy: updated, At: now() });
        policy = updated;
        capabilities.clear();
        return updated;
      });
    },
    recover: () => withState(async (state) => {
      const seen = new Map();
      for (const record of [...state.records.values()]) if (SUSPECT.has(record.State)) {
        if (!(await superseded(record.Owner, instance, seen))) continue;
        const at = now();
        const next = { ...record, State: 'UNKNOWN', ReservationStatus: 'UNKNOWN', ExecutionStatus: 'UNKNOWN',
          TerminationReason: 'OWNER_LOST_AMBIGUOUS', RecoveredAt: at, Sequence: record.Sequence + 1, At: at };
        await fault?.('BEFORE_RECOVERY_APPEND', next);
        await writeEvent(path, next);
      }
      return view(replayState(path, null), policy);
    }, { reclaim: true, expectedPolicy: false }) });
};

export const officialDeepSeekTariff = Object.freeze({
  Version: '2026-11-19', Source: 'https://api-docs.deepseek.com/quick_start/pricing/', Currency: 'USD', Unit: 1000000,
  Models: Object.freeze({ 'deepseek-flash': Object.freeze({ peakInputCacheMiss: 0.3, peakOutput: 1.2 }),
    'deepseek-v4-pro': Object.freeze({ peakInputCacheMiss: 1.32, peakOutput: 3.96 }) })
});
const tariffRates = (provider, model, policy) => {
  const custom = policy.Tariffs?.[provider]?.[model];
  if (custom) {
    if (!integer(custom.InputNanoUsdPerToken) || !integer(custom.OutputNanoUsdPerToken) ||
        typeof custom.Version !== 'string' || !/^[\w:.-]{1,160}$/u.test(custom.Version) ||
        (custom.Provenance != null && (typeof custom.Provenance !== 'string' || !/^\S{1,512}$/u.test(custom.Provenance)))) return null;
    return { input: custom.InputNanoUsdPerToken, output: custom.OutputNanoUsdPerToken,
      Version: custom.Version, Provenance: custom.Provenance ?? 'OWNER_CONFIGURED' };
  }
  if (provider !== 'deepseek') return null;
  const tariff = officialDeepSeekTariff.Models[model];
  return tariff ? { input: decimal(tariff.peakInputCacheMiss) / 1000000, output: decimal(tariff.peakOutput) / 1000000,
    Version: officialDeepSeekTariff.Version, Provenance: officialDeepSeekTariff.Source } : null;
};
const billingFor = (profile = {}) => {
  if (profile.Runtime === 'DirectAPI') return 'DIRECT_API';
  if (profile.Runtime === 'OpenCodeCLI' && profile.Provider === 'kimi' &&
    profile.ModelID?.startsWith('kimi-code-plan-global/')) return 'KIMI_CODE_SUBSCRIPTION';
  const explicit = normalizeBilling(profile.BillingClass);
  if (explicit) return explicit;
  return profile.Runtime === 'CodexCLI' ? 'CLI_SUBSCRIPTION' : profile.Runtime === 'Local' ? 'LOCAL' :
    'UNKNOWN';
};
const ownedTransition = async (ledger, entry, next, details) => {
  if (!entry.Capability) throw fail('BUDGET_DUPLICATE_ADMISSION');
  return ledger.transition(entry.RequestID, next, details);
};
const earliestDeadline = (entry) => [entry.DeadlineAt, entry.DeepSeekDeadlineAt].filter(Boolean).sort()[0] ?? null;
const handle = (ledger, entry) => Object.freeze({ ReservationID: entry.RequestID, RequestID: entry.RequestID, AttemptID: entry.AttemptID,
  Fingerprint: entry.Fingerprint, Capability: entry.Capability, Provider: entry.Provider,
  ProviderKey: entry.ProviderKey, RequestedModel: entry.RequestedModel, MissionID: entry.MissionID,
  ExecutionID: entry.ExecutionID, BillingClass: entry.BillingClass, CreatedAt: entry.CreatedAt, DeadlineAt: earliestDeadline(entry),
  dispatching: () => ownedTransition(ledger, entry, 'DISPATCHING'),
  sent: async () => { await ownedTransition(ledger, entry, 'DISPATCHING'); return ledger.transition(entry.RequestID, 'SENT'); },
  release: () => ownedTransition(ledger, entry, 'RELEASED', { TerminationReason: 'NOT_DISPATCHED' }),
  failed: (reason = 'NOT_DISPATCHED') => ownedTransition(ledger, entry, 'FAILED', { TerminationReason: reason }),
  settle: (usage, extra = {}) => ownedTransition(ledger, entry, 'SETTLED', {
    ActualInputTokens: usage?.input_tokens ?? null, ActualOutputTokens: usage?.output_tokens ?? null,
    ActualReasoningTokens: usage?.reasoning_tokens ?? null,
    ActualCost: extra.ActualCost ?? null, RuntimeModel: extra.RuntimeModel ?? null }),
  unknown: (reason) => ownedTransition(ledger, entry, 'UNKNOWN', { TerminationReason: category(reason) }) });

export const reserveWorkerExecution = async (ledger, request) => {
  const profile = request.profile ?? {};
  const billing = request.BillingClass ?? billingFor(profile);
  const entry = await ledger.reserve({ ...request, RequestID: request.RequestID ?? `worker:${request.ExecutionID}`,
    AttemptID: request.AttemptID ?? `worker:${request.ExecutionID}`, IdempotencyKey: request.IdempotencyKey ?? `worker:${request.ExecutionID}`,
    Provider: request.Provider ?? profile.Provider ?? 'external', RequestedModel: request.RequestedModel ?? profile.ModelID,
    ProfileID: request.ProfileID ?? profile.ProfileID, BillingClass: billing, ResourceType: 'WORKER_RUN',
    ReservedInputTokens: 0, ReservedOutputTokens: 0, ReservedCost: null, Currency: request.Currency,
    PricingProvenance: 'EXTERNAL_OR_SEPARATE_REQUEST_ACCOUNTING' });
  return handle(ledger, entry);
};

export const reserveProviderRequest = async (ledger, request, options = {}) => {
  const provider = request.provider ?? request.Provider;
  const model = request.model ?? request.ModelID;
  const billing = ['openai', 'deepseek', 'gigachat', 'kimi'].includes(provider) ? 'DIRECT_API' : 'UNKNOWN';
  if (!integer(request.bodyBytes) || request.bodyBytes < 1 || !integer(request.maxTokens) || request.maxTokens < 1) {
    throw fail('BUDGET_UNBOUNDED_TOKENS');
  }
  const ceiling = options.inputTokensPerByteCeiling ?? ledger.policy().inputTokensPerByteCeiling;
  if (!Number.isFinite(ceiling) || ceiling < 1) throw fail('BUDGET_INPUT_TOKEN_BOUND_REQUIRED');
  const input = Math.ceil(request.bodyBytes * ceiling);
  if (!integer(input)) throw fail('BUDGET_TOKEN_OVERFLOW');
  const tariff = billing === 'DIRECT_API' ? tariffRates(provider, model, { ...ledger.policy(), ...options }) : null;
  const priced = (inputTokens,outputTokens) => {
    if (!tariff) return null;
    const nano = BigInt(inputTokens)*BigInt(tariff.input)+BigInt(outputTokens)*BigInt(tariff.output);
    return nano<=BigInt(Number.MAX_SAFE_INTEGER) ? Number(nano) : null;
  };
  const cost = priced(input,request.maxTokens);
  const entry = await ledger.reserve({ ...request, RequestID: request.RequestID, AttemptID: request.AttemptID ?? request.RequestID,
    LogicalRequestID: request.LogicalRequestID ?? request.RequestID,
    IdempotencyKey: request.IdempotencyKey ?? request.AttemptID ?? request.RequestID, Provider: provider, ModelID: model,
    BillingClass: billing, ReservedInputTokens: input, ReservedOutputTokens: request.maxTokens, ReservedCost: cost,
    EstimateStatus: cost !== null ? 'ESTIMATED' : tariff ? 'ESTIMATE_OVERFLOW' : 'ESTIMATE_UNAVAILABLE',
    Currency: request.Currency ?? ledger.policy().Currency, TariffVersion: tariff?.Version ?? null,
    PricingProvenance: tariff?.Provenance ?? 'NO_APPLICABLE_DIRECT_TARIFF' });
  return Object.freeze({ ...handle(ledger, entry),
    settle: (usage, extra = {}) => (ledger.policy().DeepSeekApproval || entry.MissionID && entry.LimitsVersion !== undefined) && usage &&
      (usage.input_tokens > input || usage.output_tokens > request.maxTokens) ?
      ownedTransition(ledger, entry, 'UNKNOWN', { TerminationReason: ledger.policy().DeepSeekApproval ?
        'DEEPSEEK_USAGE_EXCEEDS_RESERVATION' : 'METERED_USAGE_EXCEEDS_RESERVATION' }) :
      usage && integer(usage.input_tokens) && integer(usage.output_tokens) ?
      ownedTransition(ledger, entry, 'SETTLED', { ActualInputTokens: usage.input_tokens,
        ActualOutputTokens: usage.output_tokens, ActualReasoningTokens:usage.reasoning_tokens, CostEvidence:extra.ProviderBilledUSD != null ? 'PROVIDER' : 'TARIFF',
        ActualCost: extra.ProviderBilledUSD != null ? decimal(extra.ProviderBilledUSD) : ledger.policy().DeepSeekApproval ? null :
          priced(usage.input_tokens,usage.output_tokens),
        RuntimeModel: extra.RuntimeModel ?? null }) :
      ownedTransition(ledger, entry, 'UNKNOWN', { TerminationReason: 'PROVIDER_USAGE_UNAVAILABLE',
        ActualInputTokens:integer(usage?.input_tokens)?usage.input_tokens:null, ActualOutputTokens:integer(usage?.output_tokens)?usage.output_tokens:null,
        RuntimeModel:extra.RuntimeModel ?? null }) });
};
