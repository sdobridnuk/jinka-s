// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { normalizeDeepSeekLimits } from './mission-deepseek-budget.js';

const NANO = 1_000_000_000;
export const scopeModes = Object.freeze(['LIMIT_BY_AMOUNT', 'LIMIT_BY_TIME', 'LIMIT_BY_EXECUTIONS', 'COMBINED', 'UNLIMITED_USER_LIMITS']);
const unlimited = Object.freeze({ Mode: 'UNLIMITED_USER_LIMITS' });
const fail = (code) => Object.assign(new Error(code), { code });
const bound = (number, max, label) => {
  if (!Number.isSafeInteger(number) || number < 0 || number > max) throw fail(`BUDGET_INVALID_${label}`);
  return number;
};
const scope = (value = unlimited) => {
  const { Mode, Amount, DurationSeconds, Executions } = value;
  if (!scopeModes.includes(Mode)) throw fail('BUDGET_INVALID_LIMIT_MODE');
  const combined = Mode === 'COMBINED';
  const amount = Mode === 'LIMIT_BY_AMOUNT' || combined && Amount != null;
  const duration = Mode === 'LIMIT_BY_TIME' || combined && DurationSeconds != null;
  const executions = Mode === 'LIMIT_BY_EXECUTIONS' || combined && Executions != null;
  if (combined && Number(amount) + Number(duration) + Number(executions) < 2) throw fail('BUDGET_COMBINED_FIELDS_REQUIRED');
  const result = { Mode };
  if (amount) {
    const raw = typeof Amount === 'string' ? Amount : '';
    if (!/^\d{1,7}(?:\.\d{1,9})?$/.test(raw)) throw fail('BUDGET_INVALID_AMOUNT');
    const [integer, fraction = ''] = raw.split('.');
    bound(Number(BigInt(integer) * BigInt(NANO) + BigInt(fraction.padEnd(9, '0'))), Number.MAX_SAFE_INTEGER, 'AMOUNT');
    result.Amount = raw;
  }
  if (duration) result.DurationSeconds = bound(DurationSeconds, 7 * 86400, 'DURATION');
  if (executions) result.Executions = bound(Executions, Number.MAX_SAFE_INTEGER, 'EXECUTIONS');
  return result;
};

export const normalizeMissionLimits = (value = {}) => ({
  ...(value.DefaultMissionBudgetUSD === undefined ? {} : {
    DefaultMissionBudgetUSD: scope({ Mode: 'LIMIT_BY_AMOUNT', Amount: value.DefaultMissionBudgetUSD }).Amount }),
  ...(value.DeepSeek ? { DeepSeek: normalizeDeepSeekLimits(value.DeepSeek) } : {}),
  Mission: scope(value.Mission), Supervisor: scope(value.Supervisor), Worker: scope(value.Worker),
  Workers: Object.fromEntries(Object.entries(value.Workers ?? {}).map(([id, settings]) => {
    if (!/^WORKER-(?:0|[1-9]\d{0,3})$/.test(id)) throw fail('BUDGET_INVALID_WORKER_ID');
    return [id, scope(settings)];
  }))
});

const roleFilters = (binding, candidate) => [
  { key: 'MISSION', limits: binding.Policy.Limits.Mission, test: () => true },
  ...(candidate.ExecutionRole === 'SUPERVISOR' ?
    [{ key: 'SUPERVISOR', limits: binding.Policy.Limits.Supervisor, test: (record) => record.ExecutionRole === 'SUPERVISOR' }] :
    candidate.ExecutionRole === 'WORKER' ? [
      { key: 'WORKER', limits: binding.Policy.Limits.Worker, test: (record) => record.AgentID === candidate.AgentID },
      { key: 'AGENT', limits: binding.Policy.Limits.Workers[candidate.AgentID], test: (record) => record.AgentID === candidate.AgentID }
    ] : [])
];

const amountUnits = (value) => {
  const [integer, fraction = ''] = value.split('.');
  return Number(BigInt(integer) * BigInt(NANO) + BigInt(fraction.padEnd(9, '0')));
};
const externallyTracked = record => ['EXTERNAL','HYBRID'].includes(record.BudgetMode);
const charged = (record) => !['FAILED', 'RELEASED'].includes(record.State);
const isExecution = (record) => record.ResourceType === 'WORKER_RUN' || record.ExecutionRole === 'SUPERVISOR';
const subscriptionRun = (record) => record.ResourceType === 'WORKER_RUN' &&
  ['CLI_SUBSCRIPTION', 'KIMI_CODE_SUBSCRIPTION'].includes(record.BillingClass);
const directProcess = (record) => record.ResourceType === 'WORKER_RUN' && record.BillingClass === 'DIRECT_API';
const cost = (record) => directProcess(record) ? 0 : record.ActualCost ?? record.ReservedCost;
const stats = (records) => ({
  Executions: records.filter(isExecution).length,
  Cost: records.some((record) => cost(record) == null) ? null : records.reduce((total, record) => total + cost(record), 0),
  NextDeadlineAt: records.filter((record) => ['RESERVED', 'DISPATCHING', 'SENT'].includes(record.State) && record.DeadlineAt)
    .map((record) => record.DeadlineAt).sort()[0] ?? null,
  Unknown: records.filter((record) => record.State === 'UNKNOWN').length,
  CostStatus: records.some((record) => !directProcess(record) && record.ActualCost == null) ? 'UNKNOWN' : 'KNOWN'
});
const deadline = (start, seconds) => seconds === undefined ? Infinity : start + seconds * 1000;
export const missionDeadline = (binding) => binding ? deadline(Date.parse(binding.StartedAt), binding.Policy.Limits.Mission.DurationSeconds) : Infinity;

export const missionLimitAdmission = (binding, records, candidate, now, enforceMoney = true) => {
  if (!binding) return null;
  if (!candidate.ExecutionRole) throw fail('BUDGET_EXECUTION_ROLE_REQUIRED');
  const related = [...records].filter((record) => record.MissionID === candidate.MissionID && charged(record));
  let expires = missionDeadline(binding);
  for (const { key, limits, test } of roleFilters(binding, candidate)) {
    if (!limits) continue;
    const usage = stats(related.filter(test));
    if (!candidate.OwnerUnlimitedModel && limits.Executions !== undefined && usage.Executions + Number(isExecution(candidate)) > limits.Executions) {
      throw fail(`BUDGET_${key}_EXECUTION_CAP: remaining ${Math.max(0, limits.Executions - usage.Executions)}`);
    }
    if (enforceMoney && limits.Amount !== undefined && !directProcess(candidate) && !subscriptionRun(candidate)) {
      const chargeableUsage = stats(related.filter(record => test(record) && !subscriptionRun(record) && !externallyTracked(record)));
      const estimated = cost(candidate);
      if (estimated == null || chargeableUsage.Cost == null) throw fail(`BUDGET_${key}_COST_UNKNOWN`);
      if (chargeableUsage.Cost + estimated > amountUnits(limits.Amount)) throw fail(`BUDGET_${key}_AMOUNT_CAP`);
    }
    if (key !== 'MISSION') expires = Math.min(expires, deadline(now, limits.DurationSeconds));
  }
  if (now >= expires) throw fail('BUDGET_TIME_CAP: remaining 0 seconds');
  return Number.isFinite(expires) ? new Date(expires).toISOString() : null;
};

export const missionLimitsUsage = (records, missionID) => {
  const related = [...records].filter((record) => record.MissionID === missionID && charged(record));
  const agents = [...new Set(related.filter((record) => record.ExecutionRole === 'WORKER').map((record) => record.AgentID))];
  return { Mission: stats(related), Supervisor: stats(related.filter((record) => record.ExecutionRole === 'SUPERVISOR')),
    Workers: Object.fromEntries(agents.map((id) => [id, stats(related.filter((record) => record.AgentID === id))])) };
};

export const timeLimitSignal = (at) => {
  if (!Number.isFinite(at)) return null;
  const left = at - Date.now();
  const controller = new AbortController();
  const expire = () => controller.abort(fail('BUDGET_TIME_CAP: remaining 0 seconds'));
  if (left <= 0) expire();
  else AbortSignal.timeout(left).addEventListener('abort', expire, { once: true });
  return controller.signal;
};
