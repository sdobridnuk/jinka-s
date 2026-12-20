// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { profileDisabled } from './model-execution-policy.js';
import { readFile } from 'node:fs/promises';

const tiers = ['L1', 'L2', 'L3'];
const fields = ['Quality', 'Latency', 'Cost', 'Reliability'];
const required = ['ProfileID', 'Provider', 'Runtime', 'ModelID', 'ReasoningMode', 'Tier', 'QualityScore', 'LatencyScore', 'CostScore', 'ReliabilityScore', 'BenchmarkStatus', 'LastBenchmarkedAt'];

const validate = (config) => {
  if (!config || !Array.isArray(config.profiles)) throw new Error('Model tiers require profiles array');
  if (!config.weights || fields.some((field) => !Number.isFinite(config.weights[field]) || config.weights[field] < 0)) throw new Error('Invalid model tier weights');
  if (Math.abs(fields.reduce((sum, field) => sum + config.weights[field], 0) - 1) > 1e-9) throw new Error('Model tier weights must sum to 1');
  if (!tiers.includes(config.workers?.defaultTier) || !tiers.includes(config.supervisor?.tier)) throw new Error('Invalid worker or supervisor tier');
  if (!Array.isArray(config.workers.escalation) || config.workers.escalation.some((tier) => !tiers.includes(tier))) throw new Error('Invalid escalation sequence');
  const ids = new Set();
  const identities = new Set();
  for (const profile of config.profiles) {
    if (required.some((field) => !Object.hasOwn(profile, field))) throw new Error(`Incomplete model profile: ${profile.ProfileID ?? '?'}`);
    if (ids.has(profile.ProfileID)) throw new Error(`Duplicate ProfileID: ${profile.ProfileID}`);
    ids.add(profile.ProfileID);
    const identity = [profile.Provider, profile.Runtime, profile.ModelID, profile.ReasoningMode, profile.ReasoningEffort ?? profile.ReasoningMode, profile.SpeedVariant ?? 'STANDARD', profile.EndpointProfile ?? ''].join('\0');
    if (identities.has(identity)) throw new Error(`Duplicate model profile: ${profile.ProfileID}`);
    identities.add(identity);
    if (!['UNRATED', ...tiers].includes(profile.Tier)) throw new Error(`Invalid tier: ${profile.ProfileID}`);
    if (!['UNBENCHMARKED', 'PROVISIONAL', 'VERIFIED'].includes(profile.BenchmarkStatus)) throw new Error(`Invalid benchmark status: ${profile.ProfileID}`);
    if (profile.ReasoningEffort !== undefined && profile.ReasoningEffort !== null && (typeof profile.ReasoningEffort !== 'string' || profile.ReasoningEffort === '')) throw new Error(`Invalid reasoning effort: ${profile.ProfileID}`);
    if (profile.SpeedVariant !== undefined && !['STANDARD', 'FAST', 'ULTRAFAST', 'FLEX', 'HIGHSPEED'].includes(profile.SpeedVariant)) throw new Error(`Invalid speed variant: ${profile.ProfileID}`);
    if (profile.EndpointProfile !== undefined && profile.EndpointProfile !== null && (typeof profile.EndpointProfile !== 'string' || profile.EndpointProfile === '')) throw new Error(`Invalid endpoint profile: ${profile.ProfileID}`);
    for (const metric of ['LatencyP50', 'LatencyP95', 'CostPerSuccessfulTask', 'QuotaConsumption']) {
      if (profile[metric] !== undefined && profile[metric] !== null && (!Number.isFinite(profile[metric]) || profile[metric] < 0)) throw new Error(`Invalid ${metric}: ${profile.ProfileID}`);
    }
    for (const field of fields) {
      const score = profile[`${field}Score`];
      if (score !== null && (!Number.isFinite(score) || score < 0 || score > 100)) throw new Error(`Invalid ${field}Score: ${profile.ProfileID}`);
    }
    if (profile.Tier !== 'UNRATED' && (profile.QualityScore === null || profile.BenchmarkStatus === 'UNBENCHMARKED')) throw new Error(`Tier lacks quality evidence: ${profile.ProfileID}`);
    if (!Array.isArray(profile.Capabilities) || !['CONFIRMED', 'UNVERIFIED', 'BLOCKED'].includes(profile.AuthStatus) || !['AVAILABLE', 'UNKNOWN', 'UNAVAILABLE'].includes(profile.Availability)) throw new Error(`Invalid capability or availability: ${profile.ProfileID}`);
  }
  return config;
};

const score = (profile, weights) => {
  const present = fields.filter((field) => profile[`${field}Score`] !== null);
  const total = present.reduce((sum, field) => sum + weights[field], 0);
  return total === 0 ? null : present.reduce((sum, field) => sum + profile[`${field}Score`] * weights[field], 0) / total;
};

export const modelTierResolver = (input) => {
  const config = validate(input);
  const resolve = ({ role = 'worker', tier, capabilities = [], provider, model, reasoningMode, reasoningEffort, speedVariant, endpointProfile, runtime, attempt = 0, confirmedFailure = false, allowL3 = false, reputation = null, authorizedProfiles = null } = {}) => {
    if (!Number.isInteger(attempt) || attempt < 0) throw new Error('Attempt must be a non-negative integer');
    if (attempt > 0 && !confirmedFailure) throw new Error('Escalation requires a confirmed failure');
    const sequence = config.workers.escalation;
    const target = tier || (role === 'supervisor' ? config.supervisor.tier : attempt === 0 ? config.workers.defaultTier : sequence[Math.min(attempt, sequence.length - 1)]);
    if (!tiers.includes(target)) throw new Error(`Invalid requested tier: ${target}`);
    if (target === 'L3' && role !== 'supervisor' && !allowL3) throw new Error('L3 requires explicit authorization');
    const pinned = provider !== undefined || model !== undefined || reasoningMode !== undefined || reasoningEffort !== undefined || speedVariant !== undefined || endpointProfile !== undefined || runtime !== undefined;
    const candidates = config.profiles.filter((profile) =>
      !profileDisabled(profile) && (!authorizedProfiles || authorizedProfiles.has(profile.ProfileID)) && (pinned || profile.Tier === target) &&
      (provider === undefined || profile.Provider === provider) &&
      (model === undefined || profile.ModelID === model) &&
      (reasoningMode === undefined || profile.ReasoningMode === reasoningMode) &&
      (reasoningEffort === undefined || (profile.ReasoningEffort ?? profile.ReasoningMode) === reasoningEffort) &&
      (speedVariant === undefined || profile.SpeedVariant === speedVariant) &&
      (endpointProfile === undefined || profile.EndpointProfile === endpointProfile) &&
      (runtime === undefined || profile.Runtime === runtime) &&
      profile.Enabled !== false && profile.AuthStatus === 'CONFIRMED' && profile.Availability === 'AVAILABLE' &&
      (role !== 'worker' || !config.workers.poolConfigured || config.workers.profileIDs.includes(profile.ProfileID)) &&
      (role !== 'worker' || profile.ProfileID !== config.supervisor.profileID) &&
      capabilities.every((capability) => profile.Capabilities.includes(capability)) &&
      (profile.Tier !== 'L3' || role === 'supervisor' || allowL3) &&
      (pinned || profile.BenchmarkStatus !== 'UNBENCHMARKED')
    );
    const rank = profile => {
      const prior = score(profile,config.weights) ?? -1;
      const result = reputation?.get(profile.ProfileID);
      if (!result) return prior;
      const parts = [result.InternalAdjustedScore,result.TaskFitScore].filter(Number.isFinite);
      if (!parts.length || !result.ScoreConfidence) return prior;
      const observed = parts.reduce((sum,value)=>sum+value,0)/parts.length;
      return prior + (observed-prior)*result.ScoreConfidence/2;
    };
    candidates.sort((left, right) => {
      if (reputation && rank(right)!==rank(left)) return rank(right)-rank(left);
      if (role === 'worker' && config.workers.poolConfigured) {
        return config.workers.profileIDs.indexOf(left.ProfileID) - config.workers.profileIDs.indexOf(right.ProfileID);
      }
      if ((left.CostScore === null) !== (right.CostScore === null)) return left.CostScore === null ? 1 : -1;
      return (score(right, config.weights) ?? -1) - (score(left, config.weights) ?? -1) || left.ProfileID.localeCompare(right.ProfileID);
    });
    if (candidates.length === 0) throw new Error(`No eligible profile for ${target}`);
    return Object.freeze({ profile: candidates[0], tier: candidates[0].Tier, score: score(candidates[0], config.weights), costKnown: candidates[0].CostScore !== null });
  };
  return Object.freeze({ resolve, profiles: () => [...config.profiles] });
};

export const loadModelTiers = async (path) => modelTierResolver(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));
