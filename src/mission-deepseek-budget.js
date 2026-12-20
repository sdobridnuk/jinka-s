// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const deepSeekModes = ['COST_LIMITED', 'TIME_LIMITED', 'COMBINED', 'UNLIMITED_USER_LIMITS'];
const fail = (code) => Object.assign(new Error(code), { code });
const integer = (value, maximum) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw fail('DEEPSEEK_INVALID_BOUND');
  return value;
};

export const normalizeDeepSeekLimits = (value) => {
  const { Mode } = value;
  if (!deepSeekModes.includes(Mode)) throw fail('DEEPSEEK_INVALID_MODE');
  if (Mode === 'UNLIMITED_USER_LIMITS') return { Mode };
  const result = { Mode, Requests: integer(value.Requests, 100000),
    DurationSeconds: integer(value.DurationSeconds, 86400), RequestTimeoutSeconds: integer(value.RequestTimeoutSeconds, 900) };
  if (Mode === 'TIME_LIMITED') {
    if (value.AcknowledgeUnboundedSpend !== true) throw fail('DEEPSEEK_TIME_ONLY_ACKNOWLEDGEMENT_REQUIRED');
    return { ...result, AcknowledgeUnboundedSpend: true };
  }
  if (typeof value.Amount !== 'string' || !/^\d{1,6}(?:\.\d{1,9})?$/.test(value.Amount))
    throw fail('DEEPSEEK_INVALID_AMOUNT');
  return { ...result, Amount: value.Amount,
    InputTokens: integer(value.InputTokens, 1000000000), OutputTokens: integer(value.OutputTokens, 1000000000) };
};

export const deepSeekWindow = (approval, settings, records, now) => {
  const first = records.reduce((earliest, item) => Math.min(earliest, Date.parse(item.CreatedAt)), now);
  return first + 1000 * Math.min(approval.MaxDurationSeconds, settings.DurationSeconds ?? Infinity);
};

export const deepSeekAdmission = (approval, settings, records, now, requested) => {
  if (!settings) throw fail('DEEPSEEK_F4_POLICY_REQUIRED');
  if (settings.Requests !== undefined && requested >= settings.Requests) throw fail('DEEPSEEK_F4_REQUEST_CAP');
  const wall = deepSeekWindow(approval, settings, records, now);
  const timeout = now + 1000 * Math.min(approval.MaxRequestTimeoutSeconds, settings.RequestTimeoutSeconds ?? Infinity);
  const deadline = Math.min(wall, timeout);
  if (deadline <= now) throw fail('DEEPSEEK_TIME_CAP');
  return new Date(deadline).toISOString();
};

export const deepSeekRecord = (record) => record.ResourceType === 'API_REQUEST' && record.Provider === 'deepseek';
