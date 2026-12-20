// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';

export const OWNER_RESERVE_WEEKLY_PERCENT = 25;
export const DEFAULT_SHORT_TERM_RESERVE_PERCENT = 20;
export const QUOTA_MAX_AGE_MS = 120_000;
const weekMinutes = 7 * 24 * 60;

const holdReasonsRu = Object.freeze({
  "QUOTA_UNAVAILABLE": "\u041a\u0432\u043e\u0442\u0430 \u043d\u0435\u0434\u043e\u0441\u0442\u0443\u043f\u043d\u0430. \u0422\u0440\u0435\u0431\u0443\u0435\u0442\u0441\u044f \u0443\u0441\u043f\u0435\u0448\u043d\u043e\u0435 \u0438\u0437\u043c\u0435\u0440\u0435\u043d\u0438\u0435 Codex.",
  "QUOTA_STALE": "\u041f\u043e\u0441\u043b\u0435\u0434\u043d\u0435\u0435 \u0438\u0437\u043c\u0435\u0440\u0435\u043d\u0438\u0435 \u043a\u0432\u043e\u0442\u044b \u0443\u0441\u0442\u0430\u0440\u0435\u043b\u043e.",
  "QUOTA_WINDOW_UNVERIFIED": "Codex \u043d\u0435 \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u043b \u0432\u0441\u0435 \u043e\u0431\u044f\u0437\u0430\u0442\u0435\u043b\u044c\u043d\u044b\u0435 \u043e\u043a\u043d\u0430 \u043a\u0432\u043e\u0442\u044b.",
  "QUOTA_PROVIDER_PERMISSION_UNKNOWN": "Codex \u043d\u0435 \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u043b \u0434\u043e\u0441\u0442\u0443\u043f\u043d\u043e\u0441\u0442\u044c \u0432\u043a\u043b\u044e\u0447\u0451\u043d\u043d\u043e\u0439 \u043a\u0432\u043e\u0442\u044b.",
  "QUOTA_PROVIDER_HOLD": "Codex \u043f\u0440\u0438\u043e\u0441\u0442\u0430\u043d\u043e\u0432\u0438\u043b \u0434\u043e\u0441\u0442\u0443\u043f \u043f\u043e \u043f\u043e\u0434\u043f\u0438\u0441\u043a\u0435.",
  "QUOTA_TRANSPORT_UNAVAILABLE": "\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u043f\u043e\u043b\u0443\u0447\u0438\u0442\u044c \u0434\u0430\u043d\u043d\u044b\u0435 \u0447\u0435\u0440\u0435\u0437 VPN.",
  "SUBSCRIPTION_AUTH_UNVERIFIED": "\u0410\u0432\u0442\u043e\u0440\u0438\u0437\u0430\u0446\u0438\u044f \u043f\u043e\u0434\u043f\u0438\u0441\u043a\u0438 \u043d\u0435 \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043d\u0430.",
  "PURCHASED_CREDITS_REQUIRE_HOLD": "\u041d\u0430 \u0430\u043a\u043a\u0430\u0443\u043d\u0442\u0435 \u043c\u043e\u0433\u0443\u0442 \u0431\u044b\u0442\u044c \u0434\u043e\u0441\u0442\u0443\u043f\u043d\u044b \u043a\u0443\u043f\u043b\u0435\u043d\u043d\u044b\u0435 \u043a\u0440\u0435\u0434\u0438\u0442\u044b.",
  "OWNER_RESERVE_HOLD": "\u0414\u043e\u0441\u0442\u0438\u0433\u043d\u0443\u0442 \u0440\u0435\u0437\u0435\u0440\u0432 \u0432\u043b\u0430\u0434\u0435\u043b\u044c\u0446\u0430 \u0432 25%.",
  "SHORT_TERM_RESERVE_HOLD": "\u0414\u043e\u0441\u0442\u0438\u0433\u043d\u0443\u0442 \u0440\u0435\u0437\u0435\u0440\u0432 \u043a\u0440\u0430\u0442\u043a\u043e\u0441\u0440\u043e\u0447\u043d\u043e\u0439 \u043a\u0432\u043e\u0442\u044b.",
  "QUOTA_FORECAST_UNRELIABLE": "\u0414\u043b\u044f \u0434\u043e\u043f\u0443\u0441\u043a\u0430 \u043c\u0438\u0441\u0441\u0438\u0438 \u043d\u0435 \u0445\u0432\u0430\u0442\u0430\u0435\u0442 \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0451\u043d\u043d\u043e\u0439 \u043e\u0446\u0435\u043d\u043a\u0438 \u0440\u0430\u0441\u0445\u043e\u0434\u0430.",
  "FORECAST_OWNER_RESERVE": "\u041f\u043e \u043f\u0440\u043e\u0433\u043d\u043e\u0437\u0443 \u043d\u043e\u0432\u0430\u044f \u043c\u0438\u0441\u0441\u0438\u044f \u0437\u0430\u0442\u0440\u043e\u043d\u0435\u0442 \u0440\u0435\u0437\u0435\u0440\u0432 \u0432\u043b\u0430\u0434\u0435\u043b\u044c\u0446\u0430.",
  "QUOTA_PACING": "\u0414\u0435\u0439\u0441\u0442\u0432\u0443\u0435\u0442 \u0443\u0432\u0435\u043b\u0438\u0447\u0435\u043d\u043d\u044b\u0439 \u0438\u043d\u0442\u0435\u0440\u0432\u0430\u043b \u043f\u0435\u0440\u0435\u0434 \u0441\u043b\u0435\u0434\u0443\u044e\u0449\u0438\u043c \u0437\u0430\u043f\u0443\u0441\u043a\u043e\u043c.",
  "CRITICAL_PRIORITY_REQUIRED": "\u041f\u043e \u0442\u0435\u043a\u0443\u0449\u0435\u0439 \u043a\u0432\u043e\u0442\u0435 \u0434\u043e\u043f\u0443\u0441\u043a\u0430\u044e\u0442\u0441\u044f \u0442\u043e\u043b\u044c\u043a\u043e \u0437\u0430\u0434\u0430\u0447\u0438 P0.",
  "HIGH_PRIORITY_REQUIRED": "\u041f\u043e \u0442\u0435\u043a\u0443\u0449\u0435\u0439 \u043a\u0432\u043e\u0442\u0435 \u0434\u043e\u043f\u0443\u0441\u043a\u0430\u044e\u0442\u0441\u044f \u0442\u043e\u043b\u044c\u043a\u043e \u0437\u0430\u0434\u0430\u0447\u0438 P0 \u0438 P1."
});
export const quotaHoldReasonRu = code => code ? holdReasonsRu[code] ?? code : null;

export function codexPurchasedCreditsStatus(reply) {
  const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  const additional = reply?.rateLimitsByLimitId;
  const snapshots = [reply?.rateLimits, ...Object.values(isRecord(additional) ? additional : {})];
  const credits = snapshots.map(snapshot => snapshot?.credits);
  const balanceOf = credit => {
    const balance = credit?.balance;
    return typeof balance === 'string' && /^\d+(?:\.\d+)?$/.test(balance) ? /[1-9]/.test(balance) : null;
  };
  if (credits.some(credit => credit?.hasCredits === true || credit?.unlimited === true || balanceOf(credit) === true)) {
    return 'PRESENT';
  }
  if (!isRecord(reply?.rateLimits) || additional != null && !isRecord(additional)) return 'UNKNOWN';
  return credits.every(credit => isRecord(credit) && credit.hasCredits === false && credit.unlimited === false &&
    (credit.balance === null || balanceOf(credit) === false)) ? 'NONE' : 'UNKNOWN';
}

export const readCodexQuota = (reply, observedAt = Date.now()) => {
  if (!reply?.rateLimits) return null;
  const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  const additional = reply.rateLimitsByLimitId;
  const buckets = isRecord(additional) ? Object.entries(additional) : [];
  const malformed = !isRecord(reply.rateLimits) || additional != null && !isRecord(additional) ||
    buckets.length > 64 || buckets.some(([key, snapshot]) => !key || key.length > 128 || !isRecord(snapshot));
  const snapshots = [['base', reply.rateLimits], ...buckets.map(([key, row]) => ['key:' + key, row])];
  const windows = snapshots.flatMap(([bucket, row]) => ['primary', 'secondary'].filter(slot => row?.[slot] != null)
    .map(slot => ({ Bucket: bucket, Slot: slot, Used: row[slot].usedPercent, Minutes: row[slot].windowDurationMins,
      Reset: row[slot].resetsAt })));
  const resetCredits = reply.rateLimitResetCredits?.availableCount;
  return {
    ObservedAt: observedAt,
    OrdinaryUsageAllowed: reply.ordinaryUsageAllowed ?? null,
    ResetCreditsStatus: Number.isSafeInteger(resetCredits) && resetCredits >= 0 ?
      (resetCredits > 0 ? 'PRESENT' : 'NONE') : 'UNKNOWN',
    ProtocolWindows: { Base: Boolean(reply.rateLimits),
      AdditionalBuckets: buckets.length, Malformed: malformed,
      AdvertisedDurations: [...new Set(windows.map(row => row.Minutes)
        .filter(value => Number.isInteger(value) && value > 0))].sort((a, b) => a - b) },
    Exhausted: snapshots.some(([, row]) => row?.rateLimitReachedType != null || row?.spendControlReached === true),
    Windows: windows
  };
};

const moscow = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'medium'
});
const displayWindow = window => window && ({
  WindowMinutes: window.Minutes, UsedPercent: window.Used, RemainingPercent: 100 - window.Used,
  ResetsAt: new Date(window.Reset * 1000).toISOString(),
  ResetsAtMoscow: moscow.format(window.Reset * 1000)
});
const tightest = windows => windows.reduce((result, window) =>
  !result || window.Used > result.Used || window.Used === result.Used && window.Reset < result.Reset ? window : result, null);

export function codexQuotaStatus(snapshot, {
  now = Date.now(), shortReserve = DEFAULT_SHORT_TERM_RESERVE_PERCENT, priority, authenticatedPro = false
} = {}) {
  const valid = row => Number.isFinite(row?.Used) && row.Used >= 0 && row.Used <= 100 &&
    Number.isInteger(row.Minutes) && row.Minutes > 0 && Number.isSafeInteger(row.Reset) &&
    row.Reset * 1000 > now && row.Reset * 1000 <= now + row.Minutes * 60_000 + QUOTA_MAX_AGE_MS;
  const windows = Array.isArray(snapshot?.Windows) ? snapshot.Windows : [];
  const weekly = tightest(windows.filter(row => valid(row) && row.Minutes === weekMinutes));
  const short = tightest(windows.filter(row => valid(row) && row.Minutes < weekMinutes));
  // https://learn.chatgpt.com/docs/pricing (2026-12-16): Pro has no five-hour limit.
  // Limit this contract to the two matching weekly records actually observed.
  const protocol = snapshot?.ProtocolWindows;
  const weeklyOnly = authenticatedPro === true && weekly && windows.length === 2 &&
    protocol?.Base === true && protocol.Malformed === false && protocol.AdditionalBuckets === 1 &&
    protocol.AdvertisedDurations?.length === 1 && protocol.AdvertisedDurations[0] === weekMinutes &&
    ['base', 'key:codex'].every(bucket => windows.some(row => row?.Bucket === bucket && row.Slot === 'primary' &&
      row.Minutes === weekMinutes && row.Reset === weekly.Reset && row.Used === weekly.Used));
  const used = weekly ? 100 - weekly.Used : null;
  const observed = snapshot?.ObservedAt;
  const fresh = Number.isSafeInteger(observed) && observed <= now && now - observed <= QUOTA_MAX_AGE_MS;
  const contract = fresh && windows.length > 0 && !snapshot.ProtocolWindows?.Malformed && windows.every(row => valid(row) &&
    typeof row.Bucket === 'string' && (row.Bucket === 'base' || /^key:.{1,128}$/u.test(row.Bucket)) &&
    ['primary', 'secondary'].includes(row.Slot)) ? windows.map(row =>
      JSON.stringify([row.Bucket, row.Slot, row.Minutes, row.Reset])).sort() : null;
  const result = {
    Status: 'UNKNOWN', Mode: 'HOLD', HoldReason: null, Allowed: false,
    Weekly: fresh ? displayWindow(weekly) : null, ShortTerm: fresh ? displayWindow(short) : null,
    OwnerReservePercent: OWNER_RESERVE_WEEKLY_PERCENT, ShortTermReservePercent: shortReserve,
    JinkaAvailablePercentagePoints: fresh && used != null ? Math.max(0, used - OWNER_RESERVE_WEEKLY_PERCENT) : null,
    LastSuccessfulMeasurement: fresh ? new Date(observed).toISOString() : null,
    TelemetryStatus: !snapshot ? 'UNAVAILABLE' : !Number.isSafeInteger(observed) || observed > now || snapshot.ProtocolWindows?.Malformed ?
      'INVALID' : fresh ? 'FRESH' : 'STALE',
    WindowContractSHA256: contract ? createHash('sha256').update(JSON.stringify(contract)).digest('hex') : null,
    EarliestResetAt: contract ? new Date(Math.min(...windows.map(row => row.Reset)) * 1000).toISOString() : null,
    ShortTermStatus: !fresh ? 'UNVERIFIED_TELEMETRY' : short ? 'REPORTED' : weeklyOnly ? 'PRO_WEEKLY_ONLY' :
      windows.some(row => Number.isSafeInteger(row?.Minutes) && row.Minutes > 0 && row.Minutes < weekMinutes) ?
        'REPORTED_INVALID' : 'NOT_ADVERTISED_APPLICABILITY_UNCONFIRMED',
    AdvertisedWindowMinutes: fresh ? [...new Set(windows.map(row => row?.Minutes)
      .filter(value => Number.isSafeInteger(value) && value > 0))].sort((a, b) => a - b) : [],
    OrdinaryUsageAllowed: fresh && typeof snapshot.OrdinaryUsageAllowed === 'boolean' ? snapshot.OrdinaryUsageAllowed : null,
    ResetCreditsStatus: fresh && ['PRESENT', 'NONE'].includes(snapshot.ResetCreditsStatus) ? snapshot.ResetCreditsStatus : 'UNKNOWN',
    UsageAttribution: null
  };
  if (!fresh) result.HoldReason = snapshot ? 'QUOTA_STALE' : 'QUOTA_UNAVAILABLE';
  else if (!weekly || (!short && !weeklyOnly) || snapshot.ProtocolWindows?.Malformed || windows.some(row => !valid(row)) ||
    !Number.isInteger(shortReserve) || shortReserve < 0 || shortReserve > 100) result.HoldReason = 'QUOTA_WINDOW_UNVERIFIED';
  else if (snapshot.OrdinaryUsageAllowed == null) result.HoldReason = 'QUOTA_PROVIDER_PERMISSION_UNKNOWN';
  else {
    result.Status = 'CONFIRMED';
    result.Mode = used >= 75 ? 'FULL' : used >= 50 ? 'NORMAL' : used >= 40 ? 'ECONOMY' :
      used >= 35 ? 'REDUCED' : used >= 30 ? 'SLOW' : used >= 27 ? 'DRAIN' :
        used > OWNER_RESERVE_WEEKLY_PERCENT ? 'PARKING' : 'OWNER_RESERVE_HOLD';
    if (result.Mode === 'OWNER_RESERVE_HOLD') result.HoldReason = 'OWNER_RESERVE_HOLD';
    else if (short && 100 - short.Used < shortReserve) result.HoldReason = 'SHORT_TERM_RESERVE_HOLD';
    else if (snapshot.OrdinaryUsageAllowed !== true || snapshot.Exhausted ||
        windows.some(row => row.Used === 100)) result.HoldReason = 'QUOTA_PROVIDER_HOLD';
    else if (['SLOW', 'DRAIN', 'PARKING'].includes(result.Mode) && priority !== 'P0') result.HoldReason = 'CRITICAL_PRIORITY_REQUIRED';
    else if (['ECONOMY', 'REDUCED'].includes(result.Mode) && !['P0', 'P1'].includes(priority)) result.HoldReason = 'HIGH_PRIORITY_REQUIRED';
    result.Allowed = result.HoldReason === null;
  }
  return result;
}
