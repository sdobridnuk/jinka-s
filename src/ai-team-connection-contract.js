// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { assertModelExecution } from './model-execution-policy.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const HASH = /^[a-f0-9]{64}$/u;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/u;
const ROLES = ['SUPERVISOR', 'WORKER', 'TEST', 'REVIEW'];
const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MINUTE = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const UNRESOLVED = new Set(['UNKNOWN', 'RESERVED', 'DISPATCHING', 'SENT']);
const RECONCILED = new Set(['NEW', 'SETTLED', 'FAILED', 'RELEASED']);
const CREDENTIAL_REF = /^(?:env:[A-Z][A-Z0-9_]{0,62}|secret:[a-zA-Z0-9][a-zA-Z0-9._-]{0,79})$/u;
const ENDPOINT_REF = /^endpoint:[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u;

const ROUTES = {
  CODEX_CLI: { DIRECT: ['OPENAI_RESPONSES'], PROXY: ['OPENAI_RESPONSES'] },
  CLAUDE_CODE: { DIRECT: ['ANTHROPIC_MESSAGES'], PROXY: ['ANTHROPIC_MESSAGES'] },
  DEEPSEEK_HARNESS: { DIRECT: ['DEEPSEEK_CHAT'], PROXY: ['OPENAI_CHAT_COMPLETIONS', 'DEEPSEEK_CHAT'] },
  OPENCODE: { DIRECT: ['OPENAI_RESPONSES', 'OPENAI_CHAT_COMPLETIONS', 'ANTHROPIC_MESSAGES'],
    PROXY: ['OPENAI_RESPONSES', 'OPENAI_CHAT_COMPLETIONS', 'ANTHROPIC_MESSAGES'] }
};

const requireValue = (condition, message) => { if (!condition) throw Error(message); };
const matches = (value, grammar) => typeof value === 'string' && grammar.test(value);
const stamp = value => matches(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/u) &&
  Number.isFinite(Date.parse(value));
const amount = value => Number.isFinite(value) && value >= 0;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => plain(value) && Object.keys(value).every(key => allowed.includes(key));
const names = (value, allowed = null) => Array.isArray(value) && value.length > 0 &&
  value.length <= 64 && new Set(value).size === value.length &&
  value.every(item => matches(item, ID) && (!allowed || allowed.includes(item)));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const minutes = clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const printable = value => [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);

function schedule(value) {
  requireValue(keys(value, ['TimeZone', 'Windows', 'EffectiveFrom', 'EffectiveUntil', 'MaxDurationMs', 'MaxConcurrency',
    'TimeoutMs', 'RetryPolicy']),
    'CONNECTION_SCHEDULE_INVALID');
  requireValue(typeof value.TimeZone === 'string' && value.TimeZone.length <= 80, 'CONNECTION_TIME_ZONE_INVALID');
  new Intl.DateTimeFormat('en-US', { timeZone: value.TimeZone }).format();
  requireValue(Array.isArray(value.Windows) && value.Windows.length > 0 && value.Windows.length <= 28 &&
    value.Windows.every(window => keys(window, ['Days', 'Start', 'End']) && names(window.Days, WEEK) &&
      matches(window.Start, MINUTE) && matches(window.End, MINUTE) && window.Start !== window.End),
  'CONNECTION_WINDOWS_INVALID');
  requireValue(stamp(value.EffectiveFrom) && stamp(value.EffectiveUntil) &&
    Date.parse(value.EffectiveFrom) < Date.parse(value.EffectiveUntil) &&
    positiveInt(value.MaxDurationMs) && value.MaxDurationMs <= 86400000 &&
    positiveInt(value.MaxConcurrency) && value.MaxConcurrency <= 64 &&
    (value.TimeoutMs === undefined || (positiveInt(value.TimeoutMs) && value.TimeoutMs <= value.MaxDurationMs)) &&
    (value.RetryPolicy === undefined || value.RetryPolicy === 'EXPLICIT_AFTER_RECONCILIATION'), 'CONNECTION_LIMITS_INVALID');
}

function ratings(value, profile) {
  if (value === undefined) return;
  requireValue(keys(value, ['SUPERVISOR', 'WORKER']), 'CONNECTION_RATINGS_INVALID');
  for (const [role, row] of Object.entries(value)) {
    requireValue(profile.Roles.includes(role) && keys(row, ['Score', 'Count', 'Mode', 'Revision', 'ModelRevision',
      'TaskGroup', 'CohortID', 'EvidenceRef', 'AsOf']) && amount(row.Score) && row.Score <= 100 &&
      positiveInt(row.Count) && row.Mode === profile.Mode && row.Revision === profile.Revision &&
      row.ModelRevision === profile.ModelRevision && profile.TaskGroups.includes(row.TaskGroup) &&
      matches(row.CohortID, ID) && matches(row.EvidenceRef, ID) && stamp(row.AsOf), 'CONNECTION_RATING_SCOPE_INVALID');
  }
}

export function validateTeamConnection(profile) {
  requireValue(keys(profile, ['ProfileID', 'Revision', 'DisplayName', 'CLIKind', 'CLIVersion', 'AdapterRevision',
    'Mode', 'Protocol', 'AuthKind', 'EndpointRef', 'CredentialRef', 'GrantPolicyRef', 'ModelID', 'ModelRevision',
    'Roles', 'TaskGroups', 'RiskClass', 'Capabilities', 'Ratings', 'Budget', 'Performance', 'Schedule']),
  'CONNECTION_PROFILE_FIELDS_INVALID');
  requireValue(matches(profile.ProfileID, ID) && positiveInt(profile.Revision) &&
    typeof profile.DisplayName === 'string' && profile.DisplayName.trim().length > 0 &&
    profile.DisplayName.length <= 120 && printable(profile.DisplayName) &&
    Object.hasOwn(ROUTES, profile.CLIKind) && matches(profile.CLIVersion, VERSION) &&
    positiveInt(profile.AdapterRevision) && ['DIRECT', 'PROXY'].includes(profile.Mode) &&
    matches(profile.Protocol, ID) && matches(profile.GrantPolicyRef, ID) &&
    matches(profile.ModelID, MODEL) && matches(profile.ModelRevision, ID) &&
    names(profile.Roles, ROLES) && names(profile.TaskGroups) && names(profile.Capabilities) &&
    ['LOW', 'STANDARD', 'ELEVATED'].includes(profile.RiskClass), 'CONNECTION_PROFILE_INVALID');
  if (profile.Mode === 'PROXY') {
    requireValue(profile.AuthKind === 'PROXY_API_KEY' && matches(profile.EndpointRef, ENDPOINT_REF) &&
      matches(profile.CredentialRef, CREDENTIAL_REF), 'CONNECTION_PROXY_AUTH_INVALID');
  } else {
    requireValue(profile.EndpointRef == null && ['OFFICIAL_LOGIN', 'PROVIDER_API_KEY'].includes(profile.AuthKind) &&
      (profile.AuthKind === 'OFFICIAL_LOGIN' ? profile.CredentialRef == null : matches(profile.CredentialRef, CREDENTIAL_REF)),
    'CONNECTION_DIRECT_AUTH_INVALID');
  }
  schedule(profile.Schedule);
  ratings(profile.Ratings, profile);
  if (profile.Budget !== undefined) {
    const b = profile.Budget;
    requireValue(keys(b, ['Currency', 'Unit', 'Low', 'High', 'SourceRef', 'ExternalBudgetRef', 'AsOf']) &&
      matches(b.Currency, /^[A-Z]{3}$/u) && matches(b.Unit, ID) && amount(b.Low) && amount(b.High) &&
      b.High >= b.Low && matches(b.SourceRef, ID) && matches(b.ExternalBudgetRef, ID) && stamp(b.AsOf),
    'CONNECTION_BUDGET_ESTIMATE_INVALID');
  }
  if (profile.Performance !== undefined) {
    const p = profile.Performance;
    requireValue(keys(p, ['MedianLatencyMs', 'P95LatencyMs', 'Throughput', 'ThroughputUnit',
      'TimeoutRate', 'RateLimitRate', 'Reliability', 'Count', 'EvidenceRef', 'AsOf']) &&
      amount(p.MedianLatencyMs) && amount(p.P95LatencyMs) && p.P95LatencyMs >= p.MedianLatencyMs &&
      amount(p.Throughput) && matches(p.ThroughputUnit, ID) &&
      [p.TimeoutRate, p.RateLimitRate, p.Reliability].every(value => amount(value) && value <= 1) &&
      positiveInt(p.Count) && matches(p.EvidenceRef, ID) && stamp(p.AsOf), 'CONNECTION_PERFORMANCE_INVALID');
  }
  return profile;
}

export function connectionIdentity(profile) {
  validateTeamConnection(profile);
  const { ProfileID, Revision, CLIKind, CLIVersion, AdapterRevision, Mode, Protocol, AuthKind,
    EndpointRef, CredentialRef, GrantPolicyRef, ModelID, ModelRevision, Roles, TaskGroups, Capabilities,
    RiskClass, Schedule } = profile;
  const { TimeZone, Windows, EffectiveFrom, EffectiveUntil, MaxDurationMs, MaxConcurrency, TimeoutMs, RetryPolicy } = Schedule;
  return digest({ ProfileID, Revision, CLIKind, CLIVersion, AdapterRevision, Mode, Protocol, AuthKind,
    EndpointRef, CredentialRef, GrantPolicyRef, ModelID, ModelRevision, Roles, TaskGroups, Capabilities, RiskClass,
    Schedule: { TimeZone, Windows: Windows.map(({ Days, Start, End }) => ({ Days, Start, End })),
      EffectiveFrom, EffectiveUntil, MaxDurationMs, MaxConcurrency, TimeoutMs, RetryPolicy } });
}

export function connectionCompatibility(profile, receipt) {
  const profileSHA = connectionIdentity(profile);
  if (!ROUTES[profile.CLIKind][profile.Mode].includes(profile.Protocol)) return 'UNSUPPORTED';
  if (!keys(receipt, ['ProfileSHA256', 'CLIVersion', 'AdapterRevision', 'Protocol', 'Status', 'EvidenceSHA256']) ||
      receipt.ProfileSHA256 !== profileSHA || receipt.CLIVersion !== profile.CLIVersion ||
      receipt.AdapterRevision !== profile.AdapterRevision || receipt.Protocol !== profile.Protocol ||
      !matches(receipt.EvidenceSHA256, HASH)) return 'UNKNOWN';
  return ['VERIFIED', 'UNSUPPORTED'].includes(receipt.Status) ? receipt.Status : 'UNKNOWN';
}

export function connectionLaunchContract(profile, receipt) {
  requireValue(connectionCompatibility(profile, receipt) === 'VERIFIED', 'CONNECTION_COMPATIBILITY_UNVERIFIED');
  const { ProfileID, Revision, CLIKind, CLIVersion, AdapterRevision, ModelID, ModelRevision,
    Mode, Protocol, AuthKind, EndpointRef, CredentialRef } = profile;
  return Object.freeze({ ProfileID, Revision, CLIKind, CLIVersion, AdapterRevision, ModelID, ModelRevision,
    Mode, Protocol, AuthKind, EndpointRef: EndpointRef ?? null, CredentialRef: CredentialRef ?? null,
    ProfileSHA256: connectionIdentity(profile) });
}

export function connectionInWindow(profile, now) {
  validateTeamConnection(profile);
  const { EffectiveFrom, EffectiveUntil, TimeZone, Windows } = profile.Schedule;
  if (!Number.isFinite(now) || now < Date.parse(EffectiveFrom) || now >= Date.parse(EffectiveUntil)) return false;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TimeZone,
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const local = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const previous = WEEK[(WEEK.indexOf(local.weekday) + 6) % 7];
  const minute = Number(local.hour) * 60 + Number(local.minute);
  return Windows.some(({ Days, Start, End }) => {
    const open = minutes(Start), close = minutes(End);
    if (open < close) return Days.includes(local.weekday) && minute >= open && minute < close;
    return (Days.includes(local.weekday) && minute >= open) || (Days.includes(previous) && minute < close);
  });
}

export function checkConnectionAdmission(profile, { receipt, grant, verifyGrant, role, taskGroup, requiredCapabilities = [],
  durationMs, activeCount, priorState, now = Date.now() }) {
  const route = connectionLaunchContract(profile, receipt);
  assertModelExecution(profile.CLIKind, profile.ModelID, profile.ProfileID);
  requireValue(grant?.ProfileSHA256 === route.ProfileSHA256 && grant.Role === role &&
    grant.TaskGroup === taskGroup && grant.GrantPolicyRef === profile.GrantPolicyRef &&
    stamp(grant.ExpiresAt) && typeof verifyGrant === 'function' && verifyGrant(grant) === true &&
    profile.Roles.includes(role) && profile.TaskGroups.includes(taskGroup) && Array.isArray(requiredCapabilities) &&
    requiredCapabilities.every(capability => profile.Capabilities.includes(capability)),
  'CONNECTION_GRANT_INVALID');
  requireValue(!UNRESOLVED.has(priorState) && RECONCILED.has(priorState), 'CONNECTION_ATTEMPT_UNRESOLVED');
  requireValue(connectionInWindow(profile, now) && positiveInt(durationMs) &&
    durationMs <= profile.Schedule.MaxDurationMs && now + durationMs <= Date.parse(grant.ExpiresAt) &&
    durationMs <= (profile.Schedule.TimeoutMs ?? profile.Schedule.MaxDurationMs) &&
    now + durationMs <= Date.parse(profile.Schedule.EffectiveUntil) &&
    Number.isSafeInteger(activeCount) && activeCount >= 0 && activeCount < profile.Schedule.MaxConcurrency,
  'CONNECTION_SCHEDULE_OR_LIMIT_HOLD');
  return Object.freeze({ ...route, ExpiresAt: new Date(now + durationMs).toISOString() });
}
