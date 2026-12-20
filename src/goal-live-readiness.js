// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { OWNER_RESERVE_WEEKLY_PERCENT } from './codex-pro-quota.js';
import { diskReserveGiB } from './disk-reserve.js';
import { admissionAgeMs } from './subscription-telemetry.js';

// Read-only. A missing proof never becomes an authorization.
export function liveReadiness(q, caps, source, now = Date.now(), expectedModels = []) {
  const Gates = {};
  const measured = q?.LastSuccessfulMeasurement ?? null;
  const observed = new Date(now).toISOString();
  const add = (name, Status, Reason, NextAction, OperatorRequired = false, EvidenceAt = observed) => {
    Gates[name] = { Status, Reason, EvidenceAt, SourceSHA: source, NextAction, OperatorRequired };
  };
  const age = Math.max(q?.Telemetry?.AgeMs ?? Infinity, now - Date.parse(measured));
  const fresh = q?.Telemetry?.State === 'FRESH' && Number.isFinite(age) && age <= admissionAgeMs &&
    Date.parse(measured) <= now && q.Status === 'CONFIRMED';
  const outlook = q?.Forecast?.Outlook;
  const half = outlook?.Horizons?.find(h => h.Hours === 12)?.ConservativeRemainingPercent;
  const day = outlook?.Horizons?.find(h => h.Hours === 24)?.ConservativeRemainingPercent;
  const reset = outlook?.AtReset?.ConservativeRemainingPercent;
  const weekly = q?.Weekly?.RemainingPercent;
  const pending = q?.Forecast?.ActiveCommittedCost;
  const margin = q?.Forecast?.SafetyMargin;
  const beforeMission = [reset, pending, margin].every(Number.isFinite) ?
    Math.max(0, Math.ceil(reset - pending - margin - OWNER_RESERVE_WEEKLY_PERCENT) - 1) : null;
  const blockers = q?.RuntimeBlockers ?? [];
  const catalog = caps?.CodexCatalog;
  const missing = blockers.includes('OWNER_LIVE_APPROVAL_REQUIRED');
  add('PROVIDER', 'UNKNOWN', 'No effective turn identity or subscription settlement proof', 'Verify provider identity and correlated final usage');
  add('SUBSCRIPTION', q?.Allowed === false ? 'BLOCKED' : 'UNKNOWN', q?.HoldReason ?? 'No subscription settlement guarantee',
    'Recheck the authenticated plan, windows and settlement', false, measured);
  add('CREDIT_EXCLUSION', q?.PurchasedCredits === 'PRESENT' ? 'BLOCKED' : 'UNKNOWN',
    'Purchased credits ' + (q?.PurchasedCredits ?? 'UNKNOWN') + ', no enforced subscription-only receipt',
    'Obtain enforced credit exclusion, disabled reload and paid reset evidence', true, measured);
  add('TELEMETRY', fresh ? 'READY' : Number.isFinite(age) ? 'BLOCKED' : 'UNKNOWN',
    (q?.Telemetry?.State ?? 'UNKNOWN') + ', age ms ' + (Number.isFinite(age) ? age : 'unknown'),
    'Refresh through the quota monitor before admission', false, measured);
  add('FORECAST', beforeMission === 0 || [half,day,reset].some(n => Number.isFinite(n) && n <= 25) ? 'BLOCKED' :
    fresh && [half,day,reset].every(n => Number.isFinite(n) && n > 25) && q.Forecast.Admission === 'ALLOWED' ? 'READY' : 'UNKNOWN',
    '12h ' + (half ?? '?') + '%, 24h ' + (day ?? '?') + '%, reset ' + (reset ?? '?') + '%, ' + (outlook?.Confidence ?? 'unknown') +
    ', committed points ' + (pending ?? '?') + ', margin ' + (margin ?? '?') +
    ', additional whole points through reset ' + (beforeMission ?? '?'),
    'Recompute through reset with account history, commitments and a verified mission bound', false, measured);
  add('OWNER_RESERVE', q?.OwnerReservePercent === 25 && fresh && Number.isFinite(weekly) ?
    weekly > 25 ? 'READY' : 'BLOCKED' : 'UNKNOWN', 'Weekly ' + (weekly ?? '?') + '%, policy ' + (q?.OwnerReservePercent ?? '?') + '%',
    'Preserve 25% after commitments and margin', false, measured);
  const supported = catalog?.Status === 'FRESH' && expectedModels.length > 0 && expectedModels.every(id =>
    catalog.Roles?.some(r => r.RequestedModelID === id && r.CatalogListed === true && r.CatalogMedium === true));
  add('MODEL_CATALOG', supported ? 'READY' : 'UNKNOWN', catalog?.Status ?? 'No catalog',
    'Repeat authenticated model/list for both medium profiles', false, catalog?.ObservedAt ?? null);
  add('BROKER', missing ? 'BLOCKED' : 'UNKNOWN', missing ? 'No approved Broker route' : 'Socket qualification unverified',
    'Verify root policy, protected socket and Controller peer');
  add('CONNECTOR', 'UNKNOWN', 'No authenticated Worker slot or provider finality receipt', 'Verify VPN-only attachment and thread, turn and output identity');
  try {
    add('WORKER', missing ? 'BLOCKED' : 'UNKNOWN', 'No qualified leased slot',
      'Check ' + diskReserveGiB() + ' GiB free and verify source, containment and empty cgroup');
  } catch {
    add('WORKER', 'BLOCKED', 'DISK_RESERVE_HOLD', 'Verify the protected disk reserve configuration', true);
  }
  add('BUDGET_LEDGER', blockers.some(b => b.startsWith('BUDGET_')) ? 'BLOCKED' : 'UNKNOWN',
    blockers.filter(b => b.startsWith('BUDGET_')).join(', ') || 'Scoped grant unverified', 'Verify a new mission-bound Ledger allowance', true);
  add('OWNER_AUTHORIZATION', 'BLOCKED', 'No installed mission grant', 'Verify conditional OWNER scope and technical gates before privileged issuance', true);
  add('TEST_ENGINE', 'UNKNOWN', 'No live checkpoint test receipt', 'Run independent prescribed tests against the captured commit');
  add('REVIEW_ENGINE', 'UNKNOWN', 'No independent live review receipt', 'Verify distinct Reviewer identity and exact test receipt');
  add('CHECKPOINT', 'UNKNOWN', 'No live Goal checkpoint', 'Verify isolated Git commit and evidence reconciliation');
  add('ROLLBACK', 'UNKNOWN', 'No current root manifest verification in Controller',
    'Verify the saved runtime and configuration against their protected manifests before switching');
  return { Status: 'HOLD', CheckedAt: observed, SourceSHA: source, Gates,
    Subscription: { MeasuredAt: measured, WeeklyRemaining: weekly ?? null, WindowMinutes: q?.Weekly?.WindowMinutes ?? null,
      ResetAt: q?.Weekly?.ResetsAt ?? null, PurchasedCredits: q?.PurchasedCredits ?? 'UNKNOWN',
      Reserve: q?.OwnerReservePercent ?? null, PendingPoints: q?.Forecast?.ActiveCommittedCost ?? null,
      ShortTermStatus: q?.ShortTermStatus ?? 'UNKNOWN', Blockers: q?.Readiness?.Blockers ?? [],
      MissionSamples: q?.Forecast?.Prediction?.Samples ?? null, MissionUpperBound: null,
      LiveReservedPoints: q?.Forecast?.LiveReservedPoints ?? null, SafetyMargin: margin ?? null,
      AdditionalWholePointsToReset: beforeMission, Outlook: outlook ?? null } };
}
