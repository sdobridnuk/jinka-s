// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { OWNER_RESERVE_WEEKLY_PERCENT, QUOTA_MAX_AGE_MS } from './codex-pro-quota.js';

const hour = 3_600_000;
const segmentMs = hour / 4;
const maxGapMs = 5 * 60_000;
const windows = { FifteenMinutes: 0.25, Hour: 1, TwoHours: 2, ThreeHours: 3, FourHours: 4, SixHours: 6, TwelveHours: 12, Day: 24, Week: 168 };
const spacing = { FULL: 0, NORMAL: 30, ECONOMY: 60, REDUCED: 120, SLOW: 240, DRAIN: 480, PARKING: 900 };
const quantile = (values, percentile) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * percentile) - 1];
const cost = value => Number.isFinite(value) && value >= 0 && value <= 100;
const receipt = /^[a-f0-9]{64}$/;
const identity = /^[A-Za-z0-9._:-]{1,128}$/;
const matches = (value, grammar) => typeof value === 'string' && grammar.test(value);

function weeklySamples(history, reset, now) {
  const ordered = history.filter(row => row.QuotaWindow === 'WEEKLY' && row.ResetAt === reset &&
    Number.isSafeInteger(row.Timestamp) && row.Timestamp <= now && cost(row.UsedPercent))
    .sort((a, b) => a.Timestamp - b.Timestamp);
  const samples = [];
  let disputedAt = null;
  for (const row of ordered) {
    if (row.Timestamp === disputedAt) continue;
    const previous = samples.at(-1);
    if (row.Timestamp === previous?.Timestamp) {
      if (row.UsedPercent !== previous.UsedPercent) {
        disputedAt = row.Timestamp;
        samples.length = 0;
      }
      continue;
    }
    samples.push(row);
  }
  return samples;
}
const matchesMeasurement = (latest, quota, now) => latest?.Timestamp === Date.parse(quota?.LastSuccessfulMeasurement) &&
  now - latest.Timestamp <= QUOTA_MAX_AGE_MS && latest.UsedPercent === quota.Weekly?.UsedPercent;

export function quotaBurnRate(history, reset, now, excluded = []) {
  const rows = weeklySamples(history, reset, now);
  return burnRate(rows, now, excluded);
}

function quotaIncrements(rows, excluded) {
  return rows.slice(1).map((row, i) => ({
    at: row.Timestamp, gap: row.Timestamp - rows[i].Timestamp, delta: row.UsedPercent - rows[i].UsedPercent
  })).filter(row => row.gap > 0 &&
    !excluded.some(period => row.at >= period.From && row.at - row.gap <= period.To));
}

function recentBurstUpper(increments, measuredAt) {
  let delta = 0;
  for (let i = increments.length - 1; i >= 0; i--) {
    const row = increments[i];
    if (row.at <= measuredAt - segmentMs || row.gap > maxGapMs || row.delta < 0) break;
    delta += row.delta;
  }
  // Spread a measurable burst over a full rolling segment instead of extrapolating one poll.
  return delta >= 2 ? (delta + 1) * hour / segmentMs : 0;
}

function burnRate(rows, now, excluded = []) {
  const increments = quotaIncrements(rows, excluded);
  const recent = increments.filter(row => row.at >= now - hour);
  const covered = recent.reduce((duration, row) => duration + row.gap, 0);
  const observed = rows.at(-1)?.Timestamp;
  const reliable = recent.length >= 5 && covered >= segmentMs && now - observed <= QUOTA_MAX_AGE_MS &&
    recent.every(row => row.gap <= maxGapMs && row.delta >= 0);
  const Rates = {};
  for (const [label, hours] of Object.entries(windows)) {
    const samples = increments.filter(row => row.at - row.gap >= now - hours * hour);
    const duration = samples.reduce((sum, row) => sum + row.gap / hour, 0);
    if (!duration || samples.some(row => row.delta < 0)) { Rates[label] = null; continue; }
    const rates = samples.map(row => row.delta * hour / row.gap);
    const Ewma = rates.reduce((rate, sample) => rate * 0.8 + sample * 0.2, rates[0]);
    const Mean = samples.reduce((sum, row) => sum + row.delta, 0) / duration;
    Rates[label] = { Mean, Ewma, Upper: Math.max(Ewma, quantile(rates, 0.9), Mean + 1 / duration) };
  }
  const short = Rates.FifteenMinutes?.Mean;
  const longer = Rates.Hour?.Mean;
  const Current = Rates.Hour?.Ewma ?? null;
  const Upper = reliable ? Math.max(recentBurstUpper(increments, observed),
    ...Object.values(Rates).filter(Boolean).map(row => row.Upper)) : null;
  return { Rates, Current, Upper, Acceleration: short == null || longer == null ? null : short - longer, SuddenIncrease: short != null && longer != null && short > 2 * longer + 1,
    Attribution: 'ACCOUNT_WIDE' };
}

const forecastHorizons = [1, 2, 3, 6, 12, 24];
const round = value => Math.round(value * 10) / 10;

function observedTrend(rows, excluded = []) {
  const segments = [];
  let start = rows[0];
  let previous = start;
  for (const row of rows.slice(1)) {
    if (row.Timestamp - previous.Timestamp > maxGapMs || row.UsedPercent < previous.UsedPercent) {
      segments.length = 0;
      start = row;
    }
    if (excluded.some(period => row.Timestamp >= period.From && previous.Timestamp <= period.To)) start = row;
    if (row.Timestamp - start.Timestamp >= segmentMs) {
      segments.push({ Hours: (row.Timestamp - start.Timestamp) / hour, Delta: row.UsedPercent - start.UsedPercent,
        End: row.Timestamp });
      start = row;
    }
    previous = row;
  }
  if (!segments.length) return null;
  if (excluded.length && previous.Timestamp - segments.at(-1).End > hour) return null;
  const coverage = segments.reduce((sum, segment) => sum + segment.Hours, 0);
  const delta = segments.reduce((sum, segment) => sum + segment.Delta, 0);
  const rates = segments.map(segment => segment.Delta / segment.Hours);
  const center = rates.reduce((rate, sample) => rate * 0.75 + sample * 0.25, rates[0]);
  const burstUpper = recentBurstUpper(quotaIncrements(rows, excluded), previous.Timestamp);
  return { HoursObserved: round(coverage), Segments: segments.length,
    Confidence: coverage >= 6 ? 'MODERATE' : coverage >= 1 ? 'LIMITED' : 'EARLY',
    Sustained: delta / coverage, Rate: center, Upper: Math.max(center, quantile(rates, 0.9), (delta + 1) / coverage, burstUpper) };
}

export function quotaOutlook({ quota, telemetry, now = Date.now(), executionPeriods = [] }) {
  const weekly = quota?.Weekly;
  const reset = Date.parse(weekly?.ResetsAt ?? '');
  const samples = weeklySamples(telemetry, weekly?.ResetsAt, now);
  const latest = samples.at(-1);
  const fresh = matchesMeasurement(latest, quota, now) && reset > now;
  const trend = fresh ? observedTrend(samples) : null;
  const background = fresh && executionPeriods.length ? observedTrend(samples, executionPeriods) : null;
  const hoursToReset = (reset - now) / hour;
  const remaining = weekly?.RemainingPercent;
  // Stress the first hour. Beyond it use the observed duty cycle, with
  // a single rounding allowance and a 25% sustained-rate stress scenario.
  const elapsed = 168 - hoursToReset;
  const weeklyMean = elapsed > 0 ? weekly.UsedPercent / elapsed : null;
  const weight = trend ? Math.min(1, trend.HoursObserved / 6) : 0;
  const sustained = trend ? weight * trend.Sustained + (1 - weight) * (weeklyMean ?? trend.Sustained) : null;
  const sustainedUpper = trend ? Math.min(trend.Upper, sustained * 1.25) : null;
  const project = hours => {
    const near = Math.min(1, hours);
    const far = hours - near;
    const known = trend && hours > 0 && hours <= hoursToReset;
    return {
      EstimatedRemainingPercent: known ? round(Math.max(0, remaining - near * trend.Rate - far * Math.min(trend.Upper, sustained))) : null,
      ConservativeRemainingPercent: known ? Math.floor(10 * Math.max(0,
        remaining - near * trend.Upper - far * sustainedUpper)) / 10 : null
    };
  };
  const headroom = remaining - OWNER_RESERVE_WEEKLY_PERCENT;
  const reserveHours = !trend || headroom <= 0 ? null : headroom <= trend.Upper ? headroom / trend.Upper :
    sustainedUpper ? 1 + (headroom - trend.Upper) / sustainedUpper : null;
  const pacingHours = trend ? headroom / trend.Upper : null;
  const alreadyAtReserve = Number.isFinite(remaining) && remaining <= OWNER_RESERVE_WEEKLY_PERCENT;
  return {
    CompleteSegments: trend?.Segments ?? 0,
    FirstHourUpper: trend ? round(trend.Upper) : null,
    SustainedUpper: trend ? Math.ceil(sustainedUpper * 1000) / 1000 : null,
    HoursToReset: fresh ? round(hoursToReset) : null,
    Confidence: trend?.Confidence ?? 'INSUFFICIENT',
    Observations: samples.length, HoursObserved: trend?.HoursObserved ?? null,
    Background: trend ? { UpperPointsPerHour: round(background?.Upper ?? trend.Upper),
      Basis: background ? 'EXCLUDES_KNOWN_JINKA_INTERVALS' : 'ACCOUNT_WIDE_UPPER_PROXY' } : null,
    Horizons: forecastHorizons.map(Hours => ({ Hours, ...project(Hours < hoursToReset ? Hours : 0) })),
    AtReset: { ResetAt: weekly?.ResetsAt ?? null, ...project(hoursToReset) },
    ReserveETA: alreadyAtReserve ? new Date(now).toISOString() :
      reserveHours != null && reserveHours < hoursToReset ? new Date(now + reserveHours * hour).toISOString() : null,
    AddedPacingSeconds: alreadyAtReserve || !trend ? null :
      pacingHours <= 2 ? 900 : pacingHours <= 6 ? 300 : pacingHours <= 12 ? 120 : 0
  };
}

export function quotaCostPrediction(cycles, key) {
  const distinct = new Map();
  const missions = new Map();
  const receipts = new Map();
  for (const row of cycles) {
    if (row.Key !== key || row.Complete !== true || row.Attribution !== 'PROVIDER_MISSION' ||
        row.Provenance !== 'PROVIDER_OBSERVATION' || !cost(row.ActualObservedCost) ||
        !matches(row.MissionID, identity) || !matches(row.UsageFinalityReceipt, receipt) ||
        !matches(row.ExecutionApprovalSHA256, receipt)) continue;
    const signature = JSON.stringify([row.MissionID, row.UsageFinalityReceipt, row.ExecutionApprovalSHA256,
      row.ActualObservedCost, row.PredictedCost]);
    if (distinct.has(signature)) continue;
    distinct.set(signature, row);
    missions.set(row.MissionID, (missions.get(row.MissionID) ?? 0) + 1);
    receipts.set(row.UsageFinalityReceipt, (receipts.get(row.UsageFinalityReceipt) ?? 0) + 1);
  }
  const comparable = [...distinct.values()].filter(row => missions.get(row.MissionID) === 1 &&
    receipts.get(row.UsageFinalityReceipt) === 1);
  const values = comparable.map(row => row.ActualObservedCost);
  const SafetyIncrease = Math.max(0, ...comparable.filter(row => cost(row.PredictedCost))
    .map(row => row.ActualObservedCost - row.PredictedCost));
  if (values.length < 20) return { Confidence: 'INSUFFICIENT', Samples: values.length,
    ExpectedCost: null, P90Cost: null, P95Cost: null, SafetyIncrease };
  return { Confidence: 'EMPIRICAL', Samples: values.length,
    ExpectedCost: values.reduce((a, b) => a + b, 0) / values.length,
    P90Cost: quantile(values, 0.9), P95Cost: Math.max(1, quantile(values, 0.95)), SafetyIncrease };
}

export function quotaForecast(options) {
  return projectQuota(options);
}

// A verified whole-cycle ceiling is distinct from an empirical percentile.
// Only the enrolled release qualification governor supplies the second argument.
export function boundedQuotaForecast(options, bound, manualWindow) {
  if (!Number.isSafeInteger(bound?.ReservedPoints) || bound.ReservedPoints < 1 || bound.ReservedPoints > 75 ||
      !/^[a-f0-9]{64}$/.test(bound.ProofSHA256) || options.cycles?.length || options.active?.length ||
      options.lastLaunchAt != null) throw Error('GOAL_SUBSCRIPTION_LIVE_BOUND_HOLD');
  const forecast = projectQuota(options, bound.ReservedPoints);
  // Only the reset projection may be relaxed. Keep missing samples, pacing,
  // account limits, mission burn, provider ceiling and the safety margin.
  if (manualWindow && forecast.HoldReason === 'FORECAST_OWNER_RESERVE' &&
      options.quota.Weekly.RemainingPercent > 30 && manualWindow.ExpiresAt > options.now) {
    const remaining = options.quota.Weekly.RemainingPercent - forecast.ActiveCommittedCost -
      forecast.ExpectedExternalUsage - bound.ReservedPoints - forecast.SafetyMargin;
    if (remaining > OWNER_RESERVE_WEEKLY_PERCENT) Object.assign(forecast, {
      ForecastRemaining:remaining, Admission:'ALLOWED', HoldReason:null });
  }
  return { ...forecast, LiveBound: bound, ...(manualWindow && { ManualWindow:manualWindow }) };
}

function projectQuota({ quota, telemetry, cycles = [], key, active = [], lastLaunchAt,
  durationHours, executionPeriods = [], now = Date.now() }, ceiling) {
  const reset = Date.parse(quota?.Weekly?.ResetsAt ?? '');
  const rows = weeklySamples(telemetry, quota?.Weekly?.ResetsAt, now);
  const burn = burnRate(rows, now);
  const external = burnRate(rows, now, executionPeriods);
  const currentTrend = matchesMeasurement(rows.at(-1), quota, now) && burn.Upper != null;
  const prediction = quotaCostPrediction(cycles, key);
  const Outlook = quotaOutlook({ quota, telemetry, now, executionPeriods });
  const remaining = quota?.Weekly?.RemainingPercent ?? null;
  const TimeToResetHours = Number.isFinite(reset) && reset > now ? (reset - now) / hour : null;
  const ActiveCommittedCost = active == null || active.some(row => !cost(row.RemainingCost) || row.ResetAt !== quota?.Weekly?.ResetsAt)
    ? null : active.reduce((sum, row) => sum + row.RemainingCost, 0);
  const SafetyMargin = 2 + prediction.SafetyIncrease + Number(burn.SuddenIncrease);
  const runway = remaining == null || ActiveCommittedCost == null ? null :
    Math.max(0, remaining - OWNER_RESERVE_WEEKLY_PERCENT - ActiveCommittedCost - SafetyMargin);
  const ExpectedExternalUsage = !currentTrend || external.Upper == null || !Number.isFinite(durationHours) ||
    durationHours <= 0 || !TimeToResetHours || durationHours >= TimeToResetHours ? null : external.Upper * durationHours;
  const projected = currentTrend && ActiveCommittedCost != null && Outlook.AtReset.ConservativeRemainingPercent != null
    ? Math.max(0, Outlook.AtReset.ConservativeRemainingPercent - ActiveCommittedCost) : null;
  const missionCost = ceiling ?? prediction.P95Cost;
  const ForecastRemaining = projected == null || runway == null || ExpectedExternalUsage == null || missionCost == null ? null :
    Math.min(projected, remaining - ActiveCommittedCost - ExpectedExternalUsage) - missionCost - SafetyMargin;
  const TimeToOwnerReserveHours = runway == null || !currentTrend || !burn.Upper ? null : runway / burn.Upper;
  const AvailableAutonomousHours = TimeToOwnerReserveHours == null || TimeToResetHours == null ? null :
    Math.min(TimeToOwnerReserveHours, TimeToResetHours);
  const SafeBurnRate = runway == null || !currentTrend || !TimeToResetHours || external.Upper == null ? null :
    Math.max(0, runway / TimeToResetHours - external.Upper);
  const MinimumLaunchIntervalSeconds = (spacing[quota?.Mode] ?? 0) + (Outlook.AddedPacingSeconds ?? 0);
  const paced = Number.isFinite(lastLaunchAt) && now - lastLaunchAt < MinimumLaunchIntervalSeconds * 1000;
  let HoldReason = quota?.Allowed ? null : quota?.HoldReason ?? 'QUOTA_UNAVAILABLE';
  if (!HoldReason && ForecastRemaining == null) HoldReason = 'QUOTA_FORECAST_UNRELIABLE';
  if (!HoldReason && ForecastRemaining <= OWNER_RESERVE_WEEKLY_PERCENT) HoldReason = 'FORECAST_OWNER_RESERVE';
  if (!HoldReason && paced) HoldReason = 'QUOTA_PACING';
  return { Admission: !HoldReason ? 'ALLOWED' : HoldReason === 'FORECAST_OWNER_RESERVE' ? 'DENIED' : 'HOLD',
    HoldReason, Outlook, MinimumLaunchIntervalSeconds, ForecastRemaining, ActiveCommittedCost, ExpectedExternalUsage, SafetyMargin,
    UncommittedHeadroom: runway, Prediction: prediction,
    Burn: burn, ExternalBurnUpper: external.Upper, TimeToResetHours, TimeToOwnerReserveHours, SafeBurnRate, AvailableAutonomousHours,
    ProjectedRemainingAtReset: projected };
}
