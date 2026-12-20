// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { uptime } from 'node:os';
import { codexQuotaStatus } from './codex-pro-quota.js';

export const admissionAgeMs = 15000;
export const monotonicMs = () => Math.floor(uptime() * 1000);
export const snapshotDigest = body => createHash('sha256').update(JSON.stringify(body)).digest('hex');
export function intactSnapshot(snapshot) {
  if (snapshot?.Version !== 2 || !Array.isArray(snapshot.History)) return false;
  const { SHA256, ...body } = snapshot;
  return SHA256 === snapshotDigest(body);
}

export function monitoredQuota(report, options) {
  const cached = report?.LastGood;
  const authenticatedPro = intactSnapshot(report) && !report.TransportHold && report.RecoveryCount === 2 &&
    cached?.Plan === 'pro' && cached.Source === 'openai/chatgpt/account/rateLimits/read' &&
    /^[a-f0-9]{64}$/.test(cached.AccountSHA256) && report.Raw != null &&
    snapshotDigest(report.Raw) === snapshotDigest(cached.Raw);
  return codexQuotaStatus(report?.TransportHold ? null : report?.Raw, { ...options, authenticatedPro });
}

export function telemetryState(snapshot, now = Date.now(), mono = monotonicMs(), expectedAccount) {
  const cached = snapshot?.LastGood;
  const invalid = { State: 'UNAVAILABLE', Admission: 'HOLD', AgeMs: null };
  if (!intactSnapshot(snapshot) || !cached || !/^[a-f0-9]{64}$/.test(cached.AccountSHA256) ||
      expectedAccount && cached.AccountSHA256 !== expectedAccount ||
      !Number.isSafeInteger(cached.Raw?.ObservedAt) || cached.Raw.ObservedAt > now ||
      cached.MonotonicMs > mono || !Number.isFinite(cached.MonotonicMs)) return invalid;
  const AgeMs = Math.max(now - cached.Raw.ObservedAt, mono - cached.MonotonicMs);
  const measured = codexQuotaStatus(cached.Raw, { now: cached.Raw.ObservedAt, priority: 'P0' });
  if (!measured.Weekly || !measured.WindowContractSHA256 || measured.WindowContractSHA256 !== cached.Contract ||
      Date.parse(measured.EarliestResetAt) <= cached.Raw.ObservedAt + AgeMs) return invalid;
  const State = AgeMs <= 30000 ? 'FRESH' : AgeMs <= 90000 ? 'CACHED' : AgeMs <= 300000 ? 'DEGRADED' : 'STALE';
  const current = snapshot.PurchasedCredits === cached.PurchasedCredits &&
    snapshot.AutomaticReloadDisabled === cached.AutomaticReloadDisabled &&
    snapshot.AutomaticPaidResetDisabled === cached.AutomaticPaidResetDisabled && AgeMs <= admissionAgeMs && !snapshot.TransportHold && snapshot.RecoveryCount === 2 &&
    snapshotDigest(snapshot.Raw) === snapshotDigest(cached.Raw);
  return { AgeMs, State, Admission: current && monitoredQuota(snapshot, { now, priority: 'P0' }).Allowed && cached.PurchasedCredits === 'NONE' &&
    cached.AutomaticPaidResetDisabled && cached.AutomaticReloadDisabled ? 'CHECK_GOVERNOR' : 'HOLD' };
}

export function nextMeasurement(previous, response, at, mono) {
  const raw = response?.Quota;
  const quota = codexQuotaStatus(raw, { now: at, priority: 'P0' });
  const last = previous.LastGood;
  if (response?.Route !== 'CHATGPT_SUBSCRIPTION' || !['pro', 'prolite', 'promax'].includes(response.Plan) ||
      !/^[a-f0-9]{64}$/.test(response.AccountSHA256) ||
      last && last.AccountSHA256 !== response.AccountSHA256) return { error: 'SUBSCRIPTION_AUTH_UNVERIFIED' };
  if (!quota.Weekly || !quota.WindowContractSHA256 || at - raw.ObservedAt > admissionAgeMs ||
      last && raw.ObservedAt <= last.Raw.ObservedAt) return { error: 'QUOTA_MEASUREMENT_INVALID' };
  // A sibling window can reset while this counter still belongs to the same period.
  const sameWindow = (old, w) => old.Bucket === w.Bucket && old.Slot === w.Slot &&
    old.Minutes === w.Minutes && old.Reset === w.Reset;
  if (last && raw.Windows.some(w => last.Raw.Windows.some(old => sameWindow(old, w) && old.Used > w.Used))) {
    return { error: 'QUOTA_COUNTER_REGRESSION' };
  }
  const LastGood = { AccountSHA256: response.AccountSHA256, Plan: response.Plan, Source: 'openai/chatgpt/account/rateLimits/read',
    Raw: raw, MonotonicMs: mono - (at - raw.ObservedAt), Contract: quota.WindowContractSHA256,
    PurchasedCredits: ['NONE', 'PRESENT'].includes(response.PurchasedCredits) ? response.PurchasedCredits : 'UNKNOWN',
    AutomaticPaidResetDisabled: response.AutomaticPaidResetDisabled === true,
    AutomaticReloadDisabled: response.AutomaticReloadDisabled === true };
  const compatible = last && last.Contract === LastGood.Contract && last.Plan === LastGood.Plan &&
    last.MonotonicMs < LastGood.MonotonicMs && raw.ObservedAt - last.Raw.ObservedAt <= 90000 &&
    ['PurchasedCredits', 'AutomaticPaidResetDisabled', 'AutomaticReloadDisabled'].every(k => last[k] === LastGood[k]) &&
    ['OrdinaryUsageAllowed', 'Exhausted', 'ResetCreditsStatus'].every(k => last.Raw[k] === raw[k]) &&
    raw.Windows.every(w => last.Raw.Windows.some(old => sameWindow(old, w) && old.Used <= w.Used));
  return { LastGood, RecoveryCount: compatible && previous.RecoveryCount >= 1 ? 2 : 1 };
}
