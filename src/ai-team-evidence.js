// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { readFile } from 'node:fs/promises';

const freshnessMs = 90 * 86400000;
const effort = (profile) => profile.ReasoningEffort ?? profile.ReasoningMode;
const identity = (profile) => JSON.stringify([profile.Provider, profile.Runtime, profile.ModelID,
  profile.ReasoningMode, effort(profile), profile.SpeedVariant ?? 'STANDARD', profile.EndpointProfile ?? null,
  profile.BillingClass ?? null]);
const date = (value) => Number.isFinite(Date.parse(value)) ? value : null;

const json = async (path) => {
  try {
    return JSON.parse((await readFile(new URL(`../${path}`, import.meta.url), 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
};

let history;
export const loadAiTeamEvidence = () => history ??= (async () => {
  const paths = ['REAL_SCREENING_001', 'REAL_BENCHMARK_002']
    .map((id) => `docs/benchmarks/${id}/METRICS.json`);
  const correctedPath = 'docs/benchmarks/REAL_BENCHMARK_002/DEEPSEEK_1017_EVIDENCE.json';
  const [catalog, screening, benchmark, corrected] = await Promise.all([
    json('config/model-tiers.example.json'), ...paths.map(json), json(correctedPath)]);
  const routes = new Map(catalog?.profiles?.map((profile) => [profile.ProfileID, profile]));
  const matches = new Map();
  const attempted = new Set();
  for (const [index, report] of [screening, benchmark].entries()) {
    for (const task of report?.tasks ?? []) {
      const id = task.ProfileID ?? task.profileID;
      attempted.add(id);
      const route = routes.get(id);
      const requested = task.RequestedModelID ?? task.requestedModel;
      const observed = task.ServedModelID ?? task.ResolvedModelID ?? task.servedModel;
      const recordedEffort = task.EffectiveReasoningEffort ?? task.RequestedReasoningEffort ?? task.reasoningEffort;
      const at = date(task.StartedAt ?? task.startedAt);
      if (!route || !at || route.Runtime !== (task.Runtime ?? task.runtime) || route.ModelID !== requested ||
        effort(route) !== recordedEffort || (observed && observed !== requested)) continue;
      const valid = index === 0 ? task.exitCode === 0 && task.correct && task.fixtureReadObserved && task.fixtureUnchanged :
        task.TaskSuccess && observed && ['RUNTIME_CONFIRMED', 'PROVIDER_CONFIRMED'].includes(task.ModelIdentityConfidence);
      if (!valid) continue;
      const key = identity(route);
      const records = matches.get(key) ?? [];
      records.push({ Source: paths[index], ProfileID: id, TaskID: task.TaskID ?? task.taskID, At: at,
        Provider: route.Provider, ModelID: requested, Runtime: route.Runtime, BillingClass: route.BillingClass,
        IdentityConfidence: task.ModelIdentityConfidence ?? (observed ? 'OBSERVED_MODEL' : 'REQUESTED_ONLY') });
      matches.set(key, records);
    }
  }
  const route = routes.get('DEEPSEEK_V41_FLASH_1017_HIGH');
  if (corrected?.StrictT2Pass && corrected.ProcessExitCode === 0 && corrected.FinalJsonContract &&
    date(corrected.ObservedAt) && corrected.IdentityConfidence === 'RUNTIME_CONFIRMED' &&
    route?.Runtime === 'OpenCodeCLI' && route.BillingClass === 'direct_deepseek_api' &&
    route.Provider === corrected.ProviderID && route.ModelID === corrected.SelectorModelID &&
    route.EndpointProfile === corrected.EndpointBaseFromCatalog && effort(route) === corrected.RuntimeVariant &&
    corrected.RequestedModelID === corrected.RuntimeResolvedModelID &&
    route.ModelID === `${route.Provider}/${corrected.RuntimeResolvedModelID}`) {
    const key = identity(route);
    const records = matches.get(key) ?? [];
    records.push({ Source: correctedPath, ProfileID: route.ProfileID, TaskID: 'T2', At: corrected.ObservedAt,
      Provider: route.Provider, ModelID: route.ModelID, Runtime: route.Runtime, BillingClass: route.BillingClass,
      IdentityConfidence: corrected.IdentityConfidence });
    matches.set(key, records);
  }
  return { matches, attempted, available: Boolean(screening || benchmark || corrected) };
})();

export const aiTeamRating = (profile, history, now) => {
  const historical = history?.matches.get(identity(profile)) ?? [];
  const configuredAt = date(profile.LastBenchmarkedAt);
  const provenance = typeof profile.Evidence === 'string' && profile.Evidence.trim();
  const declared = provenance && configuredAt && profile.BenchmarkStatus !== 'UNBENCHMARKED' &&
    Number.isFinite(profile.QualityScore) ? [{ Source: provenance, ProfileID: profile.ProfileID, At: configuredAt,
      IdentityConfidence: 'CONFIG_RECORDED' }] : [];
  const records = [...historical, ...declared].sort((left, right) => Date.parse(right.At) - Date.parse(left.At));
  const last = records[0]?.At ?? null;
  const stale = last !== null && now - Date.parse(last) >= freshnessMs;
  const verified = profile.BenchmarkStatus === 'VERIFIED' && ['L1', 'L2', 'L3'].includes(profile.Tier) &&
    declared.length > 0 && now - Date.parse(configuredAt) < freshnessMs;
  const Rating = verified ? 'RATED' : records.length ? 'PROVISIONAL' : 'UNRATED';
  const RatingReason = verified ? 'Verified tier recorded in runtime configuration' : stale ?
    'Historical evidence is stale (90 days or older)' : records.length ? 'Screening evidence or an unconfirmed tier' :
      history?.attempted.has(profile.ProfileID) ? 'Historical runs lack usable evidence for this route and model' :
        profile.BenchmarkStatus !== 'UNBENCHMARKED' ? 'Configured benchmark has no matching source evidence' :
          history?.available ? 'No benchmark evidence found for this route and model' : 'Benchmark history unavailable';
  return { Rating, RatingReason, RatingEvidence: records, BenchmarkFreshness: last ? (stale ? 'STALE' : 'CURRENT') : null,
    ConfirmedTier: verified ? profile.Tier : null, DisplayTier: verified ? profile.Tier : 'UNRATED' };
};
